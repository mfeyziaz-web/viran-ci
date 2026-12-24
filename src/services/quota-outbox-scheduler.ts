import {
  dispatchQuotaLedgerOutbox,
  type DispatchQuotaLedgerOutboxResult,
  type QuotaOutboxDispatcherEnv
} from "./quota-ledger-outbox-dispatcher";

export interface QuotaOutboxSchedulerEnv extends QuotaOutboxDispatcherEnv {}

export interface DispatchQuotaOutboxSchedulerInput {
  nowMs: number;
  maxLedgers?: number;
  batchSize?: number;
  leaseTtlMs?: number;
  claimTtlMs?: number;
}

export interface DispatchQuotaOutboxSchedulerResult {
  status: "processed" | "busy" | "idle" | "rejected";
  examinedLedgers: number;
  results: DispatchQuotaLedgerOutboxResult[];
  cursorReset: boolean;
  code?: string;
}

interface SchedulerStateRow {
  cursor_subscription_id: string | null;
  lease_token: string | null;
  lease_until: number;
}

interface LedgerRow {
  subscription_id: string;
  ledger_key: string;
}

const DEFAULT_MAX_LEDGERS = 8;
const MAX_MAX_LEDGERS = 25;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_LEASE_TTL_MS = 120_000;

function safeInteger(value: number, minimum = 0): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

async function acquireSchedulerLease(
  db: D1Database,
  nowMs: number,
  ttlMs: number
): Promise<string | null> {
  await db.prepare(`
    INSERT INTO quota_outbox_scheduler_state (
      singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
    ) VALUES (1, NULL, NULL, 0, ?)
    ON CONFLICT(singleton_id) DO NOTHING
  `).bind(nowMs).run();

  const token = crypto.randomUUID();
  const result = await db.prepare(`
    UPDATE quota_outbox_scheduler_state
       SET lease_token = ?, lease_until = ?, updated_at = MAX(updated_at, ?)
     WHERE singleton_id = 1
       AND (lease_token IS NULL OR lease_until <= ?)
  `).bind(token, nowMs + ttlMs, nowMs, nowMs).run();

  return (result.meta.changes ?? 0) === 1 ? token : null;
}

async function renewSchedulerLease(
  db: D1Database,
  token: string,
  nowMs: number,
  ttlMs: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE quota_outbox_scheduler_state
       SET lease_until = MAX(lease_until, ?), updated_at = MAX(updated_at, ?)
     WHERE singleton_id = 1 AND lease_token = ? AND lease_until > ?
  `).bind(nowMs + ttlMs, nowMs, token, nowMs).run();
  return (result.meta.changes ?? 0) === 1;
}

async function readSchedulerState(db: D1Database): Promise<SchedulerStateRow | null> {
  return db.prepare(`
    SELECT cursor_subscription_id, lease_token, lease_until
      FROM quota_outbox_scheduler_state
     WHERE singleton_id = 1
  `).first<SchedulerStateRow>();
}

async function advanceSchedulerCursor(
  db: D1Database,
  token: string,
  subscriptionId: string,
  nowMs: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE quota_outbox_scheduler_state
       SET cursor_subscription_id = ?, updated_at = MAX(updated_at, ?)
     WHERE singleton_id = 1 AND lease_token = ? AND lease_until > ?
  `).bind(subscriptionId, nowMs, token, nowMs).run();
  return (result.meta.changes ?? 0) === 1;
}

async function resetSchedulerCursor(
  db: D1Database,
  token: string,
  nowMs: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE quota_outbox_scheduler_state
       SET cursor_subscription_id = NULL, updated_at = MAX(updated_at, ?)
     WHERE singleton_id = 1 AND lease_token = ? AND lease_until > ?
  `).bind(nowMs, token, nowMs).run();
  return (result.meta.changes ?? 0) === 1;
}

async function releaseSchedulerLease(
  db: D1Database,
  token: string,
  nowMs: number
): Promise<void> {
  await db.prepare(`
    UPDATE quota_outbox_scheduler_state
       SET lease_token = NULL, lease_until = 0, updated_at = MAX(updated_at, ?)
     WHERE singleton_id = 1 AND lease_token = ?
  `).bind(nowMs, token).run();
}

/**
 * Processes a bounded slice of the durable registry in subscription_id order.
 * The persistent keyset cursor prevents repeatedly selecting the first page;
 * it wraps only after reaching the end of the current eligible set. A crash
 * before cursor advancement replays one ledger, whose own dispatcher is
 * idempotent and fenced by a per-ledger claim.
 */
export async function dispatchQuotaOutboxScheduler(
  env: QuotaOutboxSchedulerEnv,
  input: DispatchQuotaOutboxSchedulerInput
): Promise<DispatchQuotaOutboxSchedulerResult> {
  const maxLedgers = input.maxLedgers ?? DEFAULT_MAX_LEDGERS;
  const batchSize = input.batchSize ?? DEFAULT_BATCH_SIZE;
  const leaseTtlMs = input.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const claimTtlMs = input.claimTtlMs ?? 30_000;

  if (!safeInteger(input.nowMs) ||
      !safeInteger(maxLedgers, 1) || maxLedgers > MAX_MAX_LEDGERS ||
      !safeInteger(batchSize, 1) || batchSize > 500 ||
      !safeInteger(leaseTtlMs, 1) || leaseTtlMs > 300_000 ||
      !safeInteger(claimTtlMs, 1) || claimTtlMs > 120_000 ||
      !Number.isSafeInteger(input.nowMs + leaseTtlMs)) {
    return {
      status: "rejected", examinedLedgers: 0, results: [],
      cursorReset: false, code: "invalid_input"
    };
  }

  const token = await acquireSchedulerLease(env.DB, input.nowMs, leaseTtlMs);
  if (!token) {
    return {
      status: "busy", examinedLedgers: 0, results: [],
      cursorReset: false, code: "scheduler_lease_held"
    };
  }

  const results: DispatchQuotaLedgerOutboxResult[] = [];
  let cursorReset = false;
  let nowMs = input.nowMs;
  try {
    for (let index = 0; index < maxLedgers; index++) {
      nowMs = Math.max(nowMs, input.nowMs + index);
      if (!await renewSchedulerLease(env.DB, token, nowMs, leaseTtlMs)) {
        return {
          status: results.length ? "processed" : "busy",
          examinedLedgers: results.length, results, cursorReset,
          code: "scheduler_lease_lost"
        };
      }

      const state = await readSchedulerState(env.DB);
      if (!state || state.lease_token !== token) {
        return {
          status: results.length ? "processed" : "busy",
          examinedLedgers: results.length, results, cursorReset,
          code: "scheduler_lease_lost"
        };
      }

      const next = await env.DB.prepare(`
        SELECT subscription_id, ledger_key
          FROM quota_ledger_registry
         WHERE lifecycle_state IN ('active', 'revoked')
           AND (? IS NULL OR subscription_id > ?)
         ORDER BY subscription_id
         LIMIT 1
      `).bind(state.cursor_subscription_id, state.cursor_subscription_id)
        .first<LedgerRow>();

      if (!next) {
        if (state.cursor_subscription_id !== null) {
          if (!await resetSchedulerCursor(env.DB, token, nowMs)) {
            return {
              status: results.length ? "processed" : "busy",
              examinedLedgers: results.length, results, cursorReset,
              code: "scheduler_lease_lost"
            };
          }
          cursorReset = true;
        }
        break;
      }

      const heartbeat = async (): Promise<boolean> => {
        const heartbeatNowMs = Math.max(nowMs, Date.now());
        if (!await renewSchedulerLease(env.DB, token, heartbeatNowMs, leaseTtlMs)) {
          return false;
        }
        nowMs = heartbeatNowMs;
        return true;
      };
      const result = await dispatchQuotaLedgerOutbox(env, {
        ledgerKey: next.ledger_key,
        nowMs,
        batchSize,
        claimTtlMs,
        heartbeat
      });
      results.push(result);

      nowMs = Math.max(nowMs, Date.now());
      if (!await advanceSchedulerCursor(
        env.DB, token, next.subscription_id, nowMs
      )) {
        return {
          status: "processed",
          examinedLedgers: results.length, results, cursorReset,
          code: "scheduler_lease_lost"
        };
      }
    }

    return {
      status: results.length ? "processed" : "idle",
      examinedLedgers: results.length,
      results,
      cursorReset
    };
  } finally {
    try {
      await releaseSchedulerLease(env.DB, token, Math.max(nowMs, Date.now()));
    } catch {
      // The lease is time-bounded; cleanup failure must not mask committed work.
      console.error("VIRAN quota scheduler lease release failed; lease will expire");
    }
  }
}
