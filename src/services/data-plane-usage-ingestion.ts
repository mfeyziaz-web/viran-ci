import {
  validateDataPlaneUsageReport,
  type DataPlaneUsageReport
} from "../providers/data-plane";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_SAFE_BYTES = Number.MAX_SAFE_INTEGER;
const SIGNATURE_PATTERN = /^sha256=([a-f0-9]{64})$/i;

export interface DataPlaneUsageBindings {
  DB?: D1Database;
  DATA_PLANE_REPORT_HMAC_SECRET?: string;
}

export type UsageIngestionResult =
  | { status: "accepted"; batchId: string }
  | { status: "duplicate"; batchId: string }
  | { status: "rejected"; code: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown, max = 256): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

export function parseDataPlaneUsageReport(value: unknown): DataPlaneUsageReport | null {
  if (!isRecord(value)) return null;

  const allowedFields = new Set([
    "batchId", "idempotencyKey", "sourceInstanceId", "measurementEpoch",
    "sequenceNumber", "subscriptionId", "assignmentId", "workerId", "leaseId",
    "bytesUp", "bytesDown", "observedAt"
  ]);
  if (Object.keys(value).length !== allowedFields.size ||
      Object.keys(value).some(key => !allowedFields.has(key))) return null;

  const stringFields = [
    "batchId", "idempotencyKey", "sourceInstanceId", "measurementEpoch",
    "subscriptionId", "assignmentId", "workerId", "leaseId"
  ] as const;
  if (stringFields.some(key => !isNonEmptyString(value[key]))) return null;

  const integerFields = [
    "sequenceNumber", "bytesUp", "bytesDown", "observedAt"
  ] as const;
  if (integerFields.some(key =>
    typeof value[key] !== "number" || !Number.isSafeInteger(value[key])
  )) return null;

  const report = value as unknown as DataPlaneUsageReport;
  try {
    validateDataPlaneUsageReport(report);
  } catch {
    return null;
  }

  if (report.batchId.length > 128 ||
      report.idempotencyKey.length > 256 ||
      report.sourceInstanceId.length > 128 ||
      report.measurementEpoch.length > 128 ||
      report.subscriptionId.length > 128 ||
      report.assignmentId.length > 128 ||
      report.workerId.length > 128 ||
      report.leaseId.length > 128 ||
      report.sequenceNumber < 0 ||
      report.bytesUp < 0 || report.bytesDown < 0 ||
      report.observedAt <= 0 ||
      report.bytesUp + report.bytesDown > MAX_SAFE_BYTES) {
    return null;
  }
  return report;
}

function canonicalReport(report: DataPlaneUsageReport): string {
  return JSON.stringify({
    batchId: report.batchId,
    idempotencyKey: report.idempotencyKey,
    sourceInstanceId: report.sourceInstanceId,
    measurementEpoch: report.measurementEpoch,
    sequenceNumber: report.sequenceNumber,
    subscriptionId: report.subscriptionId,
    assignmentId: report.assignmentId,
    workerId: report.workerId,
    leaseId: report.leaseId,
    bytesUp: report.bytesUp,
    bytesDown: report.bytesDown,
    observedAt: report.observedAt
  });
}

type ExistingUsageBatchRow = {
  batch_id: string;
  idempotency_key: string;
  payload_hash: string;
  integrity_status: string;
};

async function findExistingUsageBatch(
  database: D1Database,
  report: DataPlaneUsageReport,
  payloadHash: string
): Promise<UsageIngestionResult | null> {
  const existing = await database.prepare(`
    SELECT batch_id, idempotency_key, payload_hash, integrity_status
      FROM usage_batches
     WHERE idempotency_key = ?
        OR batch_id = ?
        OR (lease_id = ? AND sequence_number = ?)
     LIMIT 2
  `).bind(
    report.idempotencyKey,
    report.batchId,
    report.leaseId,
    report.sequenceNumber
  ).all<ExistingUsageBatchRow>();

  const matches = existing.results ?? [];
  if (matches.length === 0) return null;

  if (matches.length === 1 &&
      matches[0].batch_id === report.batchId &&
      matches[0].idempotency_key === report.idempotencyKey &&
      matches[0].payload_hash === payloadHash &&
      matches[0].integrity_status === "validated") {
    return { status: "duplicate", batchId: report.batchId };
  }

  return { status: "rejected", code: "idempotency_conflict" };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeHex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

export async function verifyDataPlaneUsageSignature(
  rawBody: string,
  suppliedSignature: string,
  secret: string
): Promise<boolean> {
  const match = SIGNATURE_PATTERN.exec(suppliedSignature);
  if (!match || secret.length < 32 || secret.length > 512) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody)
  );
  return constantTimeEqual(new Uint8Array(signed), decodeHex(match[1].toLowerCase()));
}

async function readLimitedBody(request: Request): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    return null;
  }
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function json(body: Record<string, string>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}

export async function ingestDataPlaneUsageReport(
  database: D1Database,
  report: DataPlaneUsageReport,
  receivedAt: number = Date.now()
): Promise<UsageIngestionResult> {
  if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0) {
    return { status: "rejected", code: "invalid_received_at" };
  }

  const billableBytes = validateDataPlaneUsageReport(report);
  if (report.observedAt > receivedAt) {
    return { status: "rejected", code: "observation_after_receipt" };
  }
  const payloadHash = await sha256Hex(canonicalReport(report));

  const existingResult = await findExistingUsageBatch(database, report, payloadHash);
  if (existingResult) return existingResult;

  // Application preflight is defense-in-depth. D1 triggers remain authoritative
  // and re-check the immutable identity and accounting window at commit.
  type StreamLeasePreflightRow = {
    reporting_mode: string | null;
    reporting_state: string;
    reservation_state: string;
    reservation_held_bytes: number;
    status: string;
    subscription_id: string;
    assignment_id: string;
    worker_id: string;
    source_instance_id: string | null;
    measurement_epoch: string | null;
    issued_at: number;
    expires_at: number;
    closed_at: number | null;
    reporting_cutoff_at: number | null;
  };

  let lease: StreamLeasePreflightRow | null;
  try {
    lease = await database.prepare(`
      SELECT reporting_mode, reporting_state, reservation_state,
             reservation_held_bytes, status, subscription_id, assignment_id,
             worker_id, source_instance_id, measurement_epoch, issued_at,
             expires_at, closed_at, reporting_cutoff_at
        FROM quota_leases
       WHERE id = ?
    `).bind(report.leaseId).first<StreamLeasePreflightRow>();
  } catch {
    return { status: "rejected", code: "lease_preflight_failed" };
  }

  if (!lease) return { status: "rejected", code: "lease_not_found" };
  if (lease.reporting_mode !== "data_plane_stream") {
    return { status: "rejected", code: "reporting_mode_mismatch" };
  }
  if (lease.subscription_id !== report.subscriptionId ||
      lease.assignment_id !== report.assignmentId ||
      lease.worker_id !== report.workerId ||
      lease.source_instance_id !== report.sourceInstanceId ||
      lease.measurement_epoch !== report.measurementEpoch) {
    return { status: "rejected", code: "stream_identity_mismatch" };
  }
  if (lease.reporting_state !== "pending" && lease.reporting_state !== "uncertain") {
    return { status: "rejected", code: "stream_reporting_closed" };
  }
  if (lease.reservation_state !== "held" ||
      !Number.isSafeInteger(lease.reservation_held_bytes) ||
      lease.reservation_held_bytes <= 0) {
    return { status: "rejected", code: "stream_reservation_not_held" };
  }
  // Expired/revoked operational leases may still report traffic observed before
  // closure, but no new traffic may be observed after the close/expiry instant.
  if (!["active", "expired", "revoked"].includes(lease.status)) {
    return { status: "rejected", code: "stream_lease_not_reportable" };
  }
  const observationDeadline = lease.closed_at ?? lease.expires_at;
  if (report.observedAt < lease.issued_at ||
      report.observedAt > observationDeadline) {
    return { status: "rejected", code: "observed_outside_lease_window" };
  }
  if (lease.reporting_cutoff_at === null ||
      receivedAt > lease.reporting_cutoff_at) {
    return { status: "rejected", code: "reporting_cutoff_passed" };
  }

  const internalId = `usage_${crypto.randomUUID()}`;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId,
    report.batchId,
    report.subscriptionId,
    report.assignmentId,
    report.workerId,
    report.leaseId,
    report.sequenceNumber,
    report.bytesUp,
    report.bytesDown,
    billableBytes,
    report.observedAt,
    receivedAt,
    report.idempotencyKey,
    payloadHash,
    report.sourceInstanceId,
    report.measurementEpoch
  );

  const validate = database.prepare(`
    UPDATE usage_batches
       SET integrity_status = 'validated'
     WHERE id = ? AND integrity_status = 'received'
  `).bind(internalId);

  try {
    const results = await database.batch([insert, validate]);
    // D1 meta.changes uses SQLite total_changes(), which includes trigger
    // side effects. The validation UPDATE can therefore report more than one
    // change even though exactly one usage batch transitioned.
    if (results.length !== 2 ||
        !results[0].success || !results[1].success ||
        results[0].meta.changes < 1 || results[1].meta.changes < 1) {
      return { status: "rejected", code: "usage_batch_not_committed" };
    }
    return { status: "accepted", batchId: report.batchId };
  } catch {
    // A concurrent identical request may win after the preflight SELECT. Re-read
    // unique identities so a committed retry is reported as duplicate, while a
    // conflicting batch/sequence remains an explicit conflict.
    try {
      const racedResult = await findExistingUsageBatch(database, report, payloadHash);
      if (racedResult) return racedResult;
    } catch {
      // Preserve the generic failure when the recovery read is unavailable.
    }

    // The D1 batch is atomic: a failed validation rolls back both the inbox row
    // and all trigger-applied quota/subscription updates.
    return { status: "rejected", code: "usage_report_not_accepted" };
  }
}

export async function handleDataPlaneUsageRequest(
  request: Request,
  bindings: DataPlaneUsageBindings
): Promise<Response> {
  if (new URL(request.url).pathname !== "/internal/data-plane/usage") {
    return json({ error: "not_found" }, 404);
  }
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }
  if (!bindings.DB || !bindings.DATA_PLANE_REPORT_HMAC_SECRET ||
      bindings.DATA_PLANE_REPORT_HMAC_SECRET.length < 32) {
    return json({ error: "service_unavailable" }, 503);
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") ?? "")) {
    return json({ error: "unsupported_media_type" }, 415);
  }

  const rawBody = await readLimitedBody(request);
  if (rawBody === null) return json({ error: "invalid_request" }, 413);

  const validSignature = await verifyDataPlaneUsageSignature(
    rawBody,
    request.headers.get("x-viran-signature") ?? "",
    bindings.DATA_PLANE_REPORT_HMAC_SECRET
  );
  if (!validSignature) return json({ error: "unauthorized" }, 401);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  const report = parseDataPlaneUsageReport(parsed);
  if (!report || !bindings.DB) return json({ error: "invalid_usage_report" }, 400);

  const result = await ingestDataPlaneUsageReport(bindings.DB, report);
  if (result.status === "accepted") {
    return json({ status: "accepted", batch_id: result.batchId }, 202);
  }
  if (result.status === "duplicate") {
    return json({ status: "duplicate", batch_id: result.batchId }, 200);
  }
  return json({ error: result.code }, result.code === "idempotency_conflict" ? 409 : 422);
}
