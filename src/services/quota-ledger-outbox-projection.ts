import type { QuotaOutboxPayload, QuotaOutboxRawEvent } from "../providers/worker-native/quota-ledger-do";

export interface QuotaFinancialProjectionEnv {
  DB: D1Database;
}

export interface QuotaFinancialProjectionInput {
  ledgerKey: string;
  subscriptionId: string;
  claimToken: string;
  event: QuotaOutboxRawEvent;
  payload: Extract<QuotaOutboxPayload, { schemaVersion: 2 }>;
  payloadHash: string;
  nowMs: number;
}

export type QuotaFinancialProjectionResult =
  | { status: "applied"; inboxId: string }
  | { status: "deferred"; code: "claim_lost" | "projection_not_committed" }
  | { status: "rejected"; code: string };

type FinancialEventType =
  | "quota.grant.issued"
  | "quota.grant.settled"
  | "quota.grant.uncertain"
  | "quota.ledger.revoked";

function safePositive(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function safeTimestamp(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function requiredIdentity(detail: Extract<QuotaOutboxPayload, { schemaVersion: 2 }>["detail"]): boolean {
  return [detail.subscriptionId, detail.sessionId, detail.assignmentId, detail.workerId,
    detail.sourceInstanceId, detail.measurementEpoch, detail.grantId]
    .every(value => typeof value === "string" && value.length > 0 && value.length <= 128);
}

function inboxEventType(eventType: string): FinancialEventType | null {
  switch (eventType) {
    case "grant.issued":
    case "session.admitted":
      return "quota.grant.issued";
    case "grant.settled":
      return "quota.grant.settled";
    case "grant.uncertain":
      return "quota.grant.uncertain";
    case "ledger.revoked":
      return "quota.ledger.revoked";
    default:
      return null;
  }
}

function validateProjection(input: QuotaFinancialProjectionInput): string | null {
  const { event, payload, subscriptionId, nowMs } = input;
  const detail = payload.detail;
  if (!Number.isSafeInteger(event.eventId) || event.eventId < 1 ||
      !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !/^[a-f0-9]{64}$/.test(input.payloadHash) ||
      detail.schemaVersion !== 2 ||
      detail.eventType !== event.eventType ||
      detail.subscriptionId !== subscriptionId ||
      !safeTimestamp(detail.occurredAtMs)) return "financial_event_identity_invalid";

  const mapped = inboxEventType(event.eventType);
  if (!mapped) return "financial_event_type_unsupported";

  if (event.eventType === "grant.issued" || event.eventType === "session.admitted") {
    if (!requiredIdentity(detail) ||
        detail.grantStatus !== "open" || detail.sessionStatus !== "active" ||
        !safePositive(detail.requestedBytes) || !safePositive(detail.grantedBytes) ||
        detail.grantedBytes > detail.requestedBytes ||
        !safePositive(detail.grantSequence) ||
        detail.batchSequence !== detail.grantSequence - 1 ||
        !safeTimestamp(detail.issuedAtMs) ||
        !safeTimestamp(detail.expiresAtMs) ||
        !safeTimestamp(detail.reportingCutoffAtMs) ||
        detail.expiresAtMs <= detail.issuedAtMs ||
        detail.reportingCutoffAtMs !== detail.expiresAtMs + 600_000 ||
        detail.reportId !== null || detail.observedAtMs !== null ||
        detail.settledAtMs !== null) return "grant_issuance_payload_invalid";
  } else if (event.eventType === "grant.settled") {
    if (!requiredIdentity(detail) ||
        detail.grantStatus !== "settled" ||
        typeof detail.reportId !== "string" || detail.reportId.length < 1 ||
        !safePositive(detail.grantedBytes) ||
        !safeTimestamp(detail.issuedAtMs) ||
        !safeTimestamp(detail.expiresAtMs) ||
        !safeTimestamp(detail.reportingCutoffAtMs) ||
        !safeTimestamp(detail.observedAtMs) ||
        !safeTimestamp(detail.settledAtMs) ||
        !safeTimestamp(detail.bytesUp) || !safeTimestamp(detail.bytesDown) ||
        !safeTimestamp(detail.settledBytes) ||
        detail.settledBytes !== detail.bytesUp + detail.bytesDown ||
        detail.settledBytes > detail.grantedBytes ||
        detail.observedAtMs < detail.issuedAtMs ||
        detail.observedAtMs > detail.expiresAtMs ||
        detail.settledAtMs < detail.observedAtMs ||
        detail.settledAtMs > nowMs ||
        nowMs > detail.reportingCutoffAtMs) return "grant_settlement_payload_invalid";
  } else if (event.eventType === "grant.uncertain") {
    if (!requiredIdentity(detail) ||
        detail.grantStatus !== "uncertain" ||
        !safePositive(detail.grantedBytes) ||
        !safeTimestamp(detail.issuedAtMs) ||
        !safeTimestamp(detail.expiresAtMs) ||
        !safeTimestamp(detail.reportingCutoffAtMs) ||
        detail.reportingCutoffAtMs !== detail.expiresAtMs + 600_000) {
      return "grant_uncertainty_payload_invalid";
    }
  } else if (event.eventType === "ledger.revoked") {
    if (detail.grantId !== null || detail.sessionId !== null ||
        detail.assignmentId !== null || detail.workerId !== null ||
        detail.sourceInstanceId !== null || detail.measurementEpoch !== null ||
        detail.subscriptionId !== subscriptionId || payload.status !== "revoked") {
      return "ledger_revocation_payload_invalid";
    }
  }
  return null;
}

/**
 * Applies one accounting Outbox event and its Inbox transition in one D1 batch.
 * The current claim token is checked by the first INSERT and every subsequent
 * statement depends on that inserted Inbox row. A stale dispatcher therefore
 * cannot project or ACK an event after losing its claim.
 */
export async function applyQuotaFinancialOutboxEvent(
  env: QuotaFinancialProjectionEnv,
  input: QuotaFinancialProjectionInput
): Promise<QuotaFinancialProjectionResult> {
  const validation = validateProjection(input);
  if (validation) return { status: "rejected", code: validation };

  const { DB } = env;
  const { ledgerKey, subscriptionId, claimToken, event, payload, payloadHash, nowMs } = input;
  const detail = payload.detail;
  const inboxId = crypto.randomUUID();
  const mappedType = inboxEventType(event.eventType) as FinancialEventType;
  const aggregateId = event.eventType === "ledger.revoked"
    ? subscriptionId : detail.grantId as string;
  const idempotencyKey = `quota-ledger:${ledgerKey}:event:${event.eventId}`;
  const payloadJson = JSON.stringify(payload);
  const claimExists = `EXISTS (
    SELECT 1 FROM quota_ledger_dispatch_claims
     WHERE ledger_id = ? AND claim_token = ? AND claimed_until > ?
  )`;

  const statements: D1PreparedStatement[] = [
    DB.prepare(`
      INSERT INTO quota_event_inbox (
        id, ledger_id, event_id, event_type, schema_version, subscription_id,
        aggregate_id, idempotency_key, payload_hash, payload_json,
        status, received_at
      )
      SELECT ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, 'received', ?
       WHERE ${claimExists}
    `).bind(
      inboxId, ledgerKey, event.eventId, mappedType, subscriptionId,
      aggregateId, idempotencyKey, payloadHash, payloadJson, nowMs,
      ledgerKey, claimToken, nowMs
    )
  ];

  if (event.eventType === "grant.issued" || event.eventType === "session.admitted") {
    statements.push(DB.prepare(`
      INSERT INTO quota_leases (
        id, subscription_id, assignment_id, worker_id, granted_bytes,
        consumed_reported_bytes, remaining_bytes, status, idempotency_key,
        issued_at, expires_at, closed_at, reporting_mode, session_id,
        source_instance_id, measurement_epoch, reporting_cutoff_at,
        reporting_state, reservation_state, reservation_held_bytes,
        reservation_released_at
      )
      SELECT ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?, NULL,
             'quota_do_final', ?, ?, ?, ?, 'pending', 'held', ?, NULL
        FROM quota_event_inbox i
       WHERE i.id = ? AND i.status = 'received'
         AND i.payload_hash = ?
         AND ${claimExists}
    `).bind(
      detail.grantId, subscriptionId, detail.assignmentId, detail.workerId,
      detail.grantedBytes, detail.grantedBytes,
      `quota-do:${ledgerKey}:grant:${detail.grantId}`,
      detail.issuedAtMs, detail.expiresAtMs, detail.sessionId,
      detail.sourceInstanceId, detail.measurementEpoch,
      detail.reportingCutoffAtMs, detail.grantedBytes,
      inboxId, payloadHash, ledgerKey, claimToken, nowMs
    ));
    statements.push(DB.prepare(`
      UPDATE quota_event_inbox
         SET status = 'applied', processed_at = ?
       WHERE id = ? AND status = 'received'
         AND EXISTS (SELECT 1 FROM quota_leases l
                      WHERE l.id = ? AND l.subscription_id = ?
                        AND l.reporting_mode = 'quota_do_final')
         AND ${claimExists}
    `).bind(
      nowMs, inboxId, detail.grantId, subscriptionId,
      ledgerKey, claimToken, nowMs
    ));
  } else if (event.eventType === "grant.settled") {
    statements.push(DB.prepare(`
      INSERT INTO quota_grant_settlements (
        grant_id, inbox_id, subscription_id, assignment_id, worker_id,
        session_id, source_instance_id, measurement_epoch, report_id,
        bytes_up, bytes_down, reported_bytes, observed_at, settled_at,
        received_at, payload_hash
      )
      SELECT ?, i.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM quota_event_inbox i
       WHERE i.id = ? AND i.status = 'received'
         AND i.payload_hash = ?
         AND ${claimExists}
    `).bind(
      detail.grantId, subscriptionId, detail.assignmentId, detail.workerId,
      detail.sessionId, detail.sourceInstanceId, detail.measurementEpoch,
      detail.reportId, detail.bytesUp, detail.bytesDown, detail.settledBytes,
      detail.observedAtMs, detail.settledAtMs, nowMs, payloadHash,
      inboxId, payloadHash, ledgerKey, claimToken, nowMs
    ));
  } else if (event.eventType === "grant.uncertain") {
    statements.push(DB.prepare(`
      UPDATE quota_leases
         SET reporting_state = 'uncertain'
       WHERE id = ? AND subscription_id = ? AND assignment_id = ?
         AND worker_id = ? AND session_id = ? AND source_instance_id = ?
         AND measurement_epoch = ? AND granted_bytes = ?
         AND issued_at = ? AND expires_at = ? AND reporting_cutoff_at = ?
         AND reporting_mode = 'quota_do_final'
         AND reporting_state = 'pending'
         AND reservation_state = 'held' AND status = 'active'
         AND EXISTS (SELECT 1 FROM quota_event_inbox i
                      WHERE i.id = ? AND i.status = 'received'
                        AND i.payload_hash = ?)
         AND ${claimExists}
    `).bind(
      detail.grantId, subscriptionId, detail.assignmentId, detail.workerId,
      detail.sessionId, detail.sourceInstanceId, detail.measurementEpoch,
      detail.grantedBytes, detail.issuedAtMs, detail.expiresAtMs,
      detail.reportingCutoffAtMs, inboxId, payloadHash,
      ledgerKey, claimToken, nowMs
    ));
    statements.push(DB.prepare(`
      UPDATE quota_event_inbox
         SET status = 'applied', processed_at = ?
       WHERE id = ? AND status = 'received'
         AND EXISTS (SELECT 1 FROM quota_leases l
                      WHERE l.id = ? AND l.reporting_state = 'uncertain'
                        AND l.reservation_state = 'held')
         AND ${claimExists}
    `).bind(
      nowMs, inboxId, detail.grantId, ledgerKey, claimToken, nowMs
    ));
  } else {
    statements.push(DB.prepare(`
      UPDATE quota_leases
         SET status = 'revoked', remaining_bytes = 0, closed_at = ?
       WHERE subscription_id = ? AND reporting_mode = 'quota_do_final'
         AND status = 'active' AND reporting_state = 'uncertain'
         AND EXISTS (SELECT 1 FROM quota_event_inbox i
                      WHERE i.id = ? AND i.status = 'received'
                        AND i.payload_hash = ?)
         AND ${claimExists}
    `).bind(
      detail.occurredAtMs, subscriptionId, inboxId, payloadHash,
      ledgerKey, claimToken, nowMs
    ));
    statements.push(DB.prepare(`
      UPDATE quota_ledger_registry
         SET lifecycle_state = 'revoked',
             updated_at = MAX(updated_at, ?)
       WHERE ledger_key = ? AND subscription_id = ?
         AND lifecycle_state IN ('active','revoked')
         AND EXISTS (SELECT 1 FROM quota_event_inbox i
                      WHERE i.id = ? AND i.status = 'received')
         AND ${claimExists}
    `).bind(
      nowMs, ledgerKey, subscriptionId, inboxId,
      ledgerKey, claimToken, nowMs
    ));
    statements.push(DB.prepare(`
      UPDATE quota_event_inbox
         SET status = 'applied', processed_at = ?
       WHERE id = ? AND status = 'received'
         AND NOT EXISTS (
           SELECT 1 FROM quota_leases l
            WHERE l.subscription_id = ? AND l.reporting_mode = 'quota_do_final'
              AND l.status = 'active'
         )
         AND EXISTS (SELECT 1 FROM quota_ledger_registry r
                      WHERE r.ledger_key = ? AND r.lifecycle_state = 'revoked')
         AND ${claimExists}
    `).bind(
      nowMs, inboxId, subscriptionId, ledgerKey,
      ledgerKey, claimToken, nowMs
    ));
  }

  statements.push(DB.prepare(`
    UPDATE quota_event_dispositions
       SET disposition = 'applied', inbox_id = ?, processed_at = ?
     WHERE ledger_id = ? AND event_id = ? AND payload_hash = ?
       AND disposition = 'received'
       AND EXISTS (SELECT 1 FROM quota_event_inbox i
                    WHERE i.id = ? AND i.status = 'applied')
       AND ${claimExists}
  `).bind(
    inboxId, nowMs, ledgerKey, event.eventId, payloadHash,
    inboxId, ledgerKey, claimToken, nowMs
  ));

  try {
    await DB.batch(statements);
  } catch {
    return { status: "deferred", code: "projection_not_committed" };
  }

  const disposition = await DB.prepare(`
    SELECT disposition, inbox_id
      FROM quota_event_dispositions
     WHERE ledger_id = ? AND event_id = ? AND payload_hash = ?
     LIMIT 1
  `).bind(ledgerKey, event.eventId, payloadHash).first<{
    disposition: string;
    inbox_id: string | null;
  }>();

  if (disposition?.disposition === "applied" && disposition.inbox_id === inboxId) {
    return { status: "applied", inboxId };
  }
  return { status: "deferred", code: "claim_lost" };
}
