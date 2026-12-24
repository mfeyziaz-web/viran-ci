import type { DataPlaneUsageReport } from "../providers/data-plane";
import {
  ingestDataPlaneUsageReport,
  parseDataPlaneUsageReport
} from "./data-plane-usage-ingestion";
import { verifyDataPlaneUsageReportWithPinnedKey } from "./data-plane-usage-pinned-verification";
import { isCanonicalDataPlaneUsageSignatureHeader } from "./data-plane-usage-ed25519-signature";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_BODY_CHUNKS = 1024;
const MAX_BODY_READ_MS = 10_000;

export interface DataPlaneUsageEd25519Bindings {
  DB?: D1Database;
}

type BodyReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; code: "missing_body" | "body_too_large" | "invalid_body" };

function cancelReaderBestEffort(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => undefined);
  } catch {
    // The rejection decision is already known.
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

async function readWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadlineAt: number
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) throw new Error("body_read_timeout");

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("body_read_timeout")), remainingMs);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readLimitedBody(request: Request): Promise<BodyReadResult> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared)) return { ok: false, code: "invalid_body" };
    if (Number(declared) > MAX_BODY_BYTES) {
      return { ok: false, code: "body_too_large" };
    }
  }
  if (!request.body) return { ok: false, code: "missing_body" };

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return { ok: false, code: "invalid_body" };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  let chunkCount = 0;
  const deadlineAt = Date.now() + MAX_BODY_READ_MS;
  try {
    while (true) {
      const part = await readWithDeadline(reader, deadlineAt);
      if (part.done) break;
      chunkCount += 1;
      if (chunkCount > MAX_BODY_CHUNKS) {
        cancelReaderBestEffort(reader);
        return { ok: false, code: "invalid_body" };
      }
      size += part.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        cancelReaderBestEffort(reader);
        return { ok: false, code: "body_too_large" };
      }
      chunks.push(part.value);
    }
  } catch {
    cancelReaderBestEffort(reader);
    return { ok: false, code: "invalid_body" };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A stalled underlying read may still be pending after best-effort cancel.
    }
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/**
 * Secure Usage HTTP handler. It is intentionally not mounted by src/index.ts.
 * Authentication uses the immutable Lease-pinned Ed25519 key; D1 ingestion
 * remains authoritative for quota commitment.
 */
export async function handleDataPlaneUsageEd25519Request(
  request: Request,
  bindings: DataPlaneUsageEd25519Bindings,
  receivedAt: number = Date.now()
): Promise<Response> {
  if (new URL(request.url).pathname !== "/internal/data-plane/usage") {
    return json({ error: "not_found" }, 404);
  }
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get("content-type") ?? "")) {
    return json({ error: "unsupported_media_type" }, 415);
  }
  const contentEncoding = request.headers.get("content-encoding");
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    return json({ error: "unsupported_media_type" }, 415);
  }

  const signatureHeader = request.headers.get("x-viran-signature") ?? "";
  if (!isCanonicalDataPlaneUsageSignatureHeader(signatureHeader)) {
    return json({ error: "unauthorized" }, 401);
  }
  // Reject malformed unauthenticated traffic before revealing D1 availability,
  // while keeping the database check ahead of any request-body reads.
  if (!bindings.DB) return json({ error: "service_unavailable" }, 503);

  const bodyResult = await readLimitedBody(request);
  if (!bodyResult.ok) {
    return json(
      { error: bodyResult.code === "body_too_large" ? "payload_too_large" : "invalid_request" },
      bodyResult.code === "body_too_large" ? 413 : 400
    );
  }

  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(bodyResult.bytes);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }

  const report: DataPlaneUsageReport | null = parseDataPlaneUsageReport(parsed);
  if (!report) return json({ error: "invalid_usage_report" }, 400);

  let authentication: Awaited<ReturnType<typeof verifyDataPlaneUsageReportWithPinnedKey>>;
  try {
    authentication = await verifyDataPlaneUsageReportWithPinnedKey({
      database: bindings.DB,
      report,
      rawBody: bodyResult.bytes,
      signatureHeader,
      receivedAt
    });
  } catch {
    return json({ error: "service_unavailable" }, 503);
  }
  if (authentication.status === "key_unavailable") {
    return json({ error: "service_unavailable" }, 503);
  }
  if (authentication.status !== "authenticated") {
    return json({ error: "unauthorized" }, 401);
  }

  try {
    const result = await ingestDataPlaneUsageReport(bindings.DB, report, receivedAt);
    if (result.status === "accepted") {
      return json({ status: "accepted", batch_id: result.batchId }, 202);
    }
    if (result.status === "duplicate") {
      return json({ status: "duplicate", batch_id: result.batchId }, 200);
    }
    return json(
      { error: result.code },
      result.code === "idempotency_conflict" ? 409 : 422
    );
  } catch {
    return json({ error: "service_unavailable" }, 503);
  }
}
