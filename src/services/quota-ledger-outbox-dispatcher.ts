import { applyQuotaFinancialOutboxEvent } from "./quota-ledger-outbox-projection";
import {
  parseQuotaOutboxPayload,
  type QuotaLedgerDO,
  type QuotaOutboxRawEvent,
  type QuotaOutboxPayload
} from "../providers/worker-native/quota-ledger-do";

export interface QuotaOutboxDispatcherEnv {
  DB: D1Database;
  QUOTA_LEDGER: DurableObjectNamespace<QuotaLedgerDO>;
}

export interface DispatchQuotaLedgerOutboxInput {
  ledgerKey: string;
  nowMs: number;
  batchSize?: number;
  claimTtlMs?: number;
  /** Renew the owning scheduler lease at safe dispatch boundaries. */
  heartbeat?: () => Promise<boolean>;
}

export type DispatchQuotaLedgerOutboxResult =
  | {
      status: "processed";
      ledgerKey: string;
      examined: number;
      acknowledged: number;
      deferred: number;
      quarantined: number;
    }
  | {
      status: "busy" | "blocked" | "unknown_ledger";
      ledgerKey: string;
      code: string;
    }
  | {
      status: "rejected";
      code: string;
    };

interface RegistryRow {
  subscription_id: string;
  ledger_key: string;
  lifecycle_state: "provisioning" | "active" | "revoked" | "reconciling" | "quarantined";
}

interface ExistingDispositionRow {
  payload_hash: string;
  disposition: "received" | "applied" | "audit_only" | "quarantined";
  inbox_id: string | null;
}

const DEFAULT_BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 500;
const DEFAULT_CLAIM_TTL_MS = 30_000;
const MAX_CLAIM_TTL_MS = 120_000;
const ACCOUNTING_EVENTS = new Set([
  "grant.issued",
  "session.admitted",
  "grant.settled",
  "grant.uncertain",
  "ledger.revoked"
]);
const AUDIT_EVENTS = new Set([
  "ledger.created",
  "session.opened",
  "session.closed"
]);

function isSafeInteger(value: number, minimum = 0): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(stableJson).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key =>
      JSON.stringify(key) + ":" + stableJson(record[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function parseClaimedSubscriptionId(ledgerKey: string): string | null {
  if (!ledgerKey.startsWith("subscription:")) return null;
  const subscriptionId = ledgerKey.slice("subscription:".length);
  return subscriptionId.length > 0 && subscriptionId.length <= 128 &&
    ledgerKey.length <= 141 ? subscriptionId : null;
}

function payloadSchemaVersion(payload: QuotaOutboxPayload): number {
  return payload.schemaVersion;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

async function writeOrphanEvidence(
  db: D1Database,
  ledgerKey: string,
  event: QuotaOutboxRawEvent,
  nowMs: number,
  code: string,
  payloadHash: string
): Promise<void> {
  const raw = event.payloadJson;
  let parsedPayload: unknown = null;
  try { parsedPayload = JSON.parse(raw) as unknown; } catch { /* preserve raw malformed evidence */ }
  const top = asRecord(parsedPayload);
  const detail = asRecord(top?.detail);
  const subscriptionId = typeof detail?.subscriptionId === "string" &&
    detail.subscriptionId.length >= 1 && detail.subscriptionId.length <= 128
    ? detail.subscriptionId : null;
  const detailEventId = typeof detail?.eventId === "string" &&
    detail.eventId.length >= 1 && detail.eventId.length <= 512
    ? detail.eventId : null;
  const schemaVersion = typeof top?.schemaVersion === "number" &&
    Number.isSafeInteger(top.schemaVersion) && top.schemaVersion >= 0 &&
    top.schemaVersion <= 2_147_483_647 ? top.schemaVersion : null;

  await db.prepare(`
    INSERT INTO quota_dispatch_orphan_quarantine (
      id, ledger_id, event_id, event_type, schema_version,
      claimed_subscription_id, detail_event_id, payload_hash,
      payload_json, quarantine_code, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ledger_id, event_id, payload_hash) DO NOTHING
  `).bind(
    crypto.randomUUID(),
    ledgerKey,
    event.eventId,
    event.eventType,
    schemaVersion,
    subscriptionId,
    detailEventId,
    payloadHash,
    raw,
    code,
    nowMs
  ).run();
}

async function acquireClaim(
  db: D1Database,
  ledgerKey: string,
  nowMs: number,
  ttlMs: number
): Promise<string | null> {
  const token = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO quota_ledger_dispatch_claims (
      ledger_id, claim_token, claimed_until, created_at, updated_at
    )
    VALUES (?, NULL, 0, ?, ?)
    ON CONFLICT(ledger_id) DO NOTHING
  `).bind(ledgerKey, nowMs, nowMs).run();

  const result = await db.prepare(`
    UPDATE quota_ledger_dispatch_claims
       SET claim_token = ?, claimed_until = ?, updated_at = ?
     WHERE ledger_id = ?
       AND (claim_token IS NULL OR claimed_until <= ?)
       AND updated_at <= ?
  `).bind(token, nowMs + ttlMs, nowMs, ledgerKey, nowMs, nowMs).run();

  return (result.meta.changes ?? 0) === 1 ? token : null;
}

export async function releaseClaim(
  db: D1Database,
  ledgerKey: string,
  token: string,
  nowMs: number
): Promise<void> {
  await db.prepare(`
    UPDATE quota_ledger_dispatch_claims
       SET claim_token = NULL, claimed_until = 0,
           updated_at = MAX(updated_at, ?)
     WHERE ledger_id = ? AND claim_token = ?
  `).bind(nowMs, ledgerKey, token).run();
}

export async function renewClaim(
  db: D1Database,
  ledgerKey: string,
  token: string,
  nowMs: number,
  ttlMs: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE quota_ledger_dispatch_claims
       SET claimed_until = ?, updated_at = ?
     WHERE ledger_id = ? AND claim_token = ?
       AND claimed_until > ?
  `).bind(nowMs + ttlMs, nowMs, ledgerKey, token, nowMs).run();
  return (result.meta.changes ?? 0) === 1;
}

async function findDisposition(
  db: D1Database,
  ledgerKey: string,
  eventId: number
): Promise<ExistingDispositionRow | null> {
  return db.prepare(`
    SELECT payload_hash, disposition, inbox_id
      FROM quota_event_dispositions
     WHERE ledger_id = ? AND event_id = ?
     LIMIT 1
  `).bind(ledgerKey, eventId).first<ExistingDispositionRow>();
}

async function recordPayloadConflict(
  db: D1Database,
  registry: RegistryRow,
  event: QuotaOutboxRawEvent,
  existing: ExistingDispositionRow,
  payloadHash: string,
  nowMs: number
): Promise<void> {
  await db.prepare(`
    INSERT INTO quota_event_conflicts (
      id, ledger_id, event_id, original_inbox_id,
      conflicting_idempotency_key, original_payload_hash,
      conflicting_payload_hash, conflict_code, conflicting_payload_json,
      observed_at, conflicting_event_type, conflicting_subscription_id
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, 'payload_hash_mismatch', ?, ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM quota_event_conflicts
        WHERE ledger_id = ? AND event_id = ? AND conflicting_payload_hash = ?
     )
  `).bind(
    crypto.randomUUID(),
    registry.ledger_key,
    event.eventId,
    existing.inbox_id,
    `quota-ledger:${registry.ledger_key}:event:${event.eventId}`,
    existing.payload_hash,
    payloadHash,
    event.payloadJson,
    nowMs,
    event.eventType,
    registry.subscription_id,
    registry.ledger_key,
    event.eventId,
    payloadHash
  ).run();
}

async function ensureReceivedDisposition(
  db: D1Database,
  registry: RegistryRow,
  event: QuotaOutboxRawEvent,
  payload: Extract<QuotaOutboxPayload, { schemaVersion: 2 }>,
  payloadHash: string,
  nowMs: number
): Promise<ExistingDispositionRow | null> {
  const idempotencyKey = `quota-ledger:${registry.ledger_key}:event:${event.eventId}`;
  const existing = await findDisposition(db, registry.ledger_key, event.eventId);
  if (existing) return existing;

  await db.prepare(`
    INSERT INTO quota_event_dispositions (
      id, ledger_id, event_id, event_type, schema_version, subscription_id,
      idempotency_key, payload_hash, payload_json, disposition, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?)
    ON CONFLICT(ledger_id, event_id) DO NOTHING
  `).bind(
    crypto.randomUUID(),
    registry.ledger_key,
    event.eventId,
    event.eventType,
    payloadSchemaVersion(payload),
    registry.subscription_id,
    idempotencyKey,
    payloadHash,
    JSON.stringify(payload),
    nowMs
  ).run();

  return findDisposition(db, registry.ledger_key, event.eventId);
}

async function markAuditOnly(
  db: D1Database,
  ledgerKey: string,
  eventId: number,
  payloadHash: string,
  claimToken: string,
  nowMs: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE quota_event_dispositions
       SET disposition = 'audit_only', processed_at = ?
     WHERE ledger_id = ? AND event_id = ?
       AND payload_hash = ? AND disposition = 'received'
       AND EXISTS (
         SELECT 1 FROM quota_ledger_dispatch_claims
          WHERE ledger_id = ? AND claim_token = ? AND claimed_until > ?
       )
  `).bind(nowMs, ledgerKey, eventId, payloadHash, ledgerKey, claimToken, nowMs).run();
  if (!result.success) return false;

  const row = await findDisposition(db, ledgerKey, eventId);
  return row?.payload_hash === payloadHash && row.disposition === "audit_only";
}

async function markQuarantined(
  db: D1Database,
  ledgerKey: string,
  eventId: number,
  payloadHash: string,
  code: string,
  claimToken: string,
  nowMs: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE quota_event_dispositions
       SET disposition = 'quarantined', processed_at = ?, rejection_code = ?
     WHERE ledger_id = ? AND event_id = ?
       AND payload_hash = ? AND disposition = 'received'
       AND EXISTS (
         SELECT 1 FROM quota_ledger_dispatch_claims
          WHERE ledger_id = ? AND claim_token = ? AND claimed_until > ?
       )
  `).bind(nowMs, code, ledgerKey, eventId, payloadHash, ledgerKey, claimToken, nowMs).run();
  if (!result.success) return false;
  const row = await findDisposition(db, ledgerKey, eventId);
  return row?.payload_hash === payloadHash && row.disposition === "quarantined";
}

/**
 * Dispatches one deterministic ledger's Outbox in numeric event order.
 *
 * Audit-only events and financial projections are committed before their DO
 * ACK. Invalid/orphan evidence is preserved without advancing the stream.
 * No route, alarm, or cron invokes this internal dispatcher.
 */
export async function dispatchQuotaLedgerOutbox(
  env: QuotaOutboxDispatcherEnv,
  input: DispatchQuotaLedgerOutboxInput
): Promise<DispatchQuotaLedgerOutboxResult> {
  const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
  const claimTtlMs = input.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS;
  const claimedSubscriptionId = parseClaimedSubscriptionId(input.ledgerKey);
  if (!claimedSubscriptionId || !isSafeInteger(input.nowMs, 0) ||
      !isSafeInteger(batchSize, 1) || batchSize > MAX_BATCH_SIZE ||
      !isSafeInteger(claimTtlMs, 1) || claimTtlMs > MAX_CLAIM_TTL_MS ||
      !Number.isSafeInteger(input.nowMs + claimTtlMs)) {
    return { status: "rejected", code: "invalid_input" };
  }

  let registry: RegistryRow | null;
  try {
    registry = await env.DB.prepare(`
      SELECT subscription_id, ledger_key, lifecycle_state
        FROM quota_ledger_registry
       WHERE ledger_key = ? LIMIT 1
    `).bind(input.ledgerKey).first<RegistryRow>();
  } catch {
    return { status: "rejected", code: "registry_lookup_failed" };
  }

  const deterministicId = env.QUOTA_LEDGER.idFromName(input.ledgerKey);
  const expectedDoId = deterministicId.toString();
  const stub = env.QUOTA_LEDGER.get(deterministicId);

  if (!registry) {
    let events: QuotaOutboxRawEvent[];
    try {
      events = await stub.getPendingOutboxRaw(batchSize);
    } catch {
      return { status: "unknown_ledger", ledgerKey: input.ledgerKey, code: "registry_missing_do_unavailable" };
    }
    let quarantined = 0;
    for (const event of events) {
      if (!isSafeInteger(event.eventId, 1) ||
          typeof event.eventType !== "string" ||
          event.eventType.length < 1 || event.eventType.length > 256 ||
          !isSafeInteger(event.createdAtMs, 0) ||
          typeof event.payloadJson !== "string" || event.payloadJson.length > 65_536) {
        continue;
      }
      const hash = await sha256Hex(stableJson({
        eventId: event.eventId, eventType: event.eventType,
        payload: (() => { try { return JSON.parse(event.payloadJson) as unknown; } catch { return event.payloadJson; } })(), createdAtMs: event.createdAtMs
      }));
      await writeOrphanEvidence(env.DB, input.ledgerKey, event, input.nowMs, "registry_not_found", hash);
      quarantined++;
    }
    return {
      status: "unknown_ledger", ledgerKey: input.ledgerKey,
      code: events.length ? "orphan_events_quarantined" : "registry_not_found"
    };
  }

  if (registry.subscription_id !== claimedSubscriptionId ||
      registry.ledger_key !== input.ledgerKey) {
    return { status: "blocked", ledgerKey: input.ledgerKey, code: "registry_identity_mismatch" };
  }
  if (registry.lifecycle_state !== "active" && registry.lifecycle_state !== "revoked") {
    return { status: "blocked", ledgerKey: input.ledgerKey, code: "registry_not_dispatchable" };
  }

  const token = await acquireClaim(env.DB, registry.ledger_key, input.nowMs, claimTtlMs);
  if (!token) return { status: "busy", ledgerKey: input.ledgerKey, code: "dispatch_claim_held" };

  let examined = 0;
  let acknowledged = 0;
  let deferred = 0;
  let quarantined = 0;
  const wallClockStartedAtMs = Date.now();
  const dispatchNowMs = () => input.nowMs + Math.max(0, Date.now() - wallClockStartedAtMs);
  const acknowledgeWithClaim = async (eventId: number): Promise<boolean> => {
    if (input.heartbeat && !await input.heartbeat()) return false;
    const nowMs = dispatchNowMs();
    if (!await renewClaim(env.DB, registry!.ledger_key, token, nowMs, claimTtlMs)) return false;
    return stub.markOutboxDelivered(eventId, nowMs);
  };
  try {
    const events = await stub.getPendingOutboxRaw(batchSize);
    for (const event of events) {
      examined++;
      if (input.heartbeat && !await input.heartbeat()) {
        deferred++;
        break;
      }
      const eventNowMs = dispatchNowMs();
      if (!await renewClaim(env.DB, registry.ledger_key, token, eventNowMs, claimTtlMs)) {
        deferred++;
        break;
      }
      if (!isSafeInteger(event.eventId, 1) || !isSafeInteger(event.createdAtMs, 0) ||
          typeof event.eventType !== "string" || event.eventType.length < 1 ||
          event.eventType.length > 128) {
        deferred++;
        break;
      }

      const payloadHash = await sha256Hex(stableJson({
        eventId: event.eventId, eventType: event.eventType,
        payload: (() => { try { return JSON.parse(event.payloadJson) as unknown; } catch { return event.payloadJson; } })(), createdAtMs: event.createdAtMs
      }));

      let payload: QuotaOutboxPayload;
      try {
        payload = parseQuotaOutboxPayload(event.payloadJson);
      } catch {
        await writeOrphanEvidence(
          env.DB, registry.ledger_key, event, eventNowMs,
          "outbox_payload_invalid", payloadHash
        );
        quarantined++;
        deferred++;
        break;
      }

      if (payload.schemaVersion !== 2) {
        await writeOrphanEvidence(
          env.DB, registry.ledger_key, event, eventNowMs,
          "legacy_outbox_snapshot_requires_reconciliation", payloadHash
        );
        quarantined++;
        deferred++;
        break;
      }

      const detail = payload.detail;
      if (detail.eventType !== event.eventType ||
          detail.subscriptionId !== registry.subscription_id ||
          !detail.eventId.startsWith(`${expectedDoId}:quota-ledger:${payload.revision}:`)) {
        await writeOrphanEvidence(
          env.DB, registry.ledger_key, event, eventNowMs,
          "outbox_identity_mismatch", payloadHash
        );
        quarantined++;
        deferred++;
        break;
      }

      const existing = await ensureReceivedDisposition(
        env.DB, registry, event, payload, payloadHash, eventNowMs
      );
      if (!existing) {
        deferred++;
        break;
      }
      if (existing.payload_hash !== payloadHash) {
        await recordPayloadConflict(env.DB, registry, event, existing, payloadHash, eventNowMs);
        quarantined++;
        deferred++;
        break;
      }

      if (existing.disposition === "applied" || existing.disposition === "audit_only") {
        if (await acknowledgeWithClaim(event.eventId)) {
          acknowledged++;
          continue;
        }
        deferred++;
        break;
      }
      if (existing.disposition === "quarantined") {
        quarantined++;
        deferred++;
        break;
      }

      if (AUDIT_EVENTS.has(event.eventType)) {
        if (!await markAuditOnly(
          env.DB, registry.ledger_key, event.eventId, payloadHash, token, eventNowMs
        )) {
          deferred++;
          break;
        }
        if (await acknowledgeWithClaim(event.eventId)) {
          acknowledged++;
          continue;
        }
        deferred++;
        break;
      }

      if (ACCOUNTING_EVENTS.has(event.eventType)) {
        if (input.heartbeat && !await input.heartbeat()) {
          deferred++;
          break;
        }
        const projection = await applyQuotaFinancialOutboxEvent(
          { DB: env.DB },
          {
            ledgerKey: registry.ledger_key,
            subscriptionId: registry.subscription_id,
            claimToken: token,
            event,
            payload,
            payloadHash,
            nowMs: eventNowMs
          }
        );
        if (projection.status === "rejected") {
          if (await markQuarantined(
            env.DB, registry.ledger_key, event.eventId, payloadHash,
            projection.code.slice(0, 96), token, eventNowMs
          )) quarantined++;
          deferred++;
          break;
        }
        if (projection.status !== "applied") {
          deferred++;
          break;
        }
        // D1 has committed the domain row, applied Inbox, and linked terminal
        // disposition in one batch. Only now may the DO Outbox row be ACKed.
        if (await acknowledgeWithClaim(event.eventId)) {
          acknowledged++;
          continue;
        }
        deferred++;
        break;
      }

      if (await markQuarantined(
        env.DB, registry.ledger_key, event.eventId, payloadHash,
        "unknown_outbox_event_type", token, eventNowMs
      )) {
        quarantined++;
      }
      deferred++;
      break;
    }

    return {
      status: "processed",
      ledgerKey: registry.ledger_key,
      examined,
      acknowledged,
      deferred,
      quarantined
    };
  } catch {
    return {
      status: "processed",
      ledgerKey: registry.ledger_key,
      examined,
      acknowledged,
      deferred: deferred + 1,
      quarantined
    };
  } finally {
    try {
      await releaseClaim(env.DB, registry.ledger_key, token, dispatchNowMs());
    } catch {
      // The claim is time-bounded; cleanup failure must not mask committed work.
      console.error("VIRAN quota dispatch claim release failed; claim will expire");
    }
  }
}
