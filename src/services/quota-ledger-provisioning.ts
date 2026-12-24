import type { QuotaLedgerDO } from "../providers/worker-native/quota-ledger-do";

export interface QuotaLedgerProvisioningEnv {
  DB: D1Database;
  QUOTA_LEDGER: DurableObjectNamespace<QuotaLedgerDO>;
}

export interface ProvisionQuotaLedgerInput {
  subscriptionId: string;
  nowMs: number;
}

export type QuotaLedgerProvisioningResult =
  | {
      status: "provisioned" | "already_active" | "reconciled";
      subscriptionId: string;
      ledgerKey: string;
    }
  | {
      status: "pending";
      subscriptionId: string;
      code: "durable_object_unavailable";
    }
  | {
      status: "rejected";
      code:
        | "invalid_input"
        | "subscription_inactive"
        | "registry_quarantined"
        | "registry_revoked"
        | "ledger_identity_mismatch"
        | "ledger_snapshot_mismatch"
        | "registry_state_conflict";
    };

interface SubscriptionProvisioningRow {
  id: string;
  status: string;
  quota_bytes: number;
  starts_at: number | null;
  expires_at: number | null;
}

interface RegistryRow {
  subscription_id: string;
  ledger_key: string;
  lifecycle_state: "provisioning" | "active" | "revoked" | "reconciling" | "quarantined";
}

interface LedgerStateSnapshot {
  subscriptionId: string | null;
  limitBytes: number;
  expiresAtMs: number;
  status: "active" | "revoked";
}

function validInput(input: ProvisionQuotaLedgerInput): boolean {
  return typeof input.subscriptionId === "string" &&
    input.subscriptionId.length > 0 &&
    input.subscriptionId.length <= 128 &&
    Number.isSafeInteger(input.nowMs) &&
    input.nowMs >= 0;
}

async function setRegistryDiagnostic(
  db: D1Database,
  subscriptionId: string,
  nowMs: number,
  state: "reconciling" | "quarantined",
  diagnosticCode: string
): Promise<void> {
  await db.prepare(`
    UPDATE quota_ledger_registry
       SET lifecycle_state = ?,
           updated_at = MAX(updated_at, ?),
           diagnostic_code = ?
     WHERE subscription_id = ?
       AND lifecycle_state IN ('provisioning', 'active', 'reconciling')
  `).bind(state, nowMs, diagnosticCode, subscriptionId).run();
}

/**
 * Idempotently provisions the deterministic QuotaLedgerDO for an active
 * subscription. D1 owns commercial state; the DO owns atomic quota state.
 * This is a retryable saga: a crash leaves a discoverable registry row and
 * the next invocation resolves the same DO identity instead of creating
 * another ledger. It is intentionally not wired to public routes or cron.
 */
export async function provisionQuotaLedger(
  env: QuotaLedgerProvisioningEnv,
  input: ProvisionQuotaLedgerInput
): Promise<QuotaLedgerProvisioningResult> {
  if (!validInput(input)) return { status: "rejected", code: "invalid_input" };

  const subscription = await env.DB.prepare(`
    SELECT id, status, quota_bytes, starts_at, expires_at
      FROM subscriptions
     WHERE id = ?
     LIMIT 1
  `).bind(input.subscriptionId).first<SubscriptionProvisioningRow>();

  if (!subscription || subscription.status !== "active" ||
      !Number.isSafeInteger(subscription.quota_bytes) || subscription.quota_bytes <= 0 ||
      !Number.isSafeInteger(subscription.expires_at) ||
      (subscription.starts_at !== null && subscription.starts_at > input.nowMs) ||
      (subscription.expires_at as number) <= input.nowMs) {
    return { status: "rejected", code: "subscription_inactive" };
  }

  const expiresAtMs = subscription.expires_at as number;
  const ledgerKey = `subscription:${subscription.id}`;

  // Claim is idempotent and only creates a registry row for a currently
  // active subscription. The unique subscription key serializes concurrent
  // provisioning attempts at the D1 boundary.
  await env.DB.prepare(`
    INSERT INTO quota_ledger_registry (
      subscription_id, ledger_key, lifecycle_state, created_at, updated_at
    )
    SELECT id, ?, 'provisioning', ?, ?
      FROM subscriptions
     WHERE id = ? AND status = 'active'
       AND (starts_at IS NULL OR starts_at <= ?)
       AND expires_at > ?
    ON CONFLICT(subscription_id) DO NOTHING
  `).bind(
    ledgerKey,
    input.nowMs,
    input.nowMs,
    subscription.id,
    input.nowMs,
    input.nowMs
  ).run();

  const registry = await env.DB.prepare(`
    SELECT subscription_id, ledger_key, lifecycle_state
      FROM quota_ledger_registry
     WHERE subscription_id = ?
     LIMIT 1
  `).bind(subscription.id).first<RegistryRow>();

  if (!registry || registry.ledger_key !== ledgerKey) {
    return { status: "rejected", code: "registry_state_conflict" };
  }
  if (registry.lifecycle_state === "quarantined") {
    return { status: "rejected", code: "registry_quarantined" };
  }
  if (registry.lifecycle_state === "revoked") {
    return { status: "rejected", code: "registry_revoked" };
  }

  const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
  let state: LedgerStateSnapshot | null;

  try {
    state = await stub.getState() as LedgerStateSnapshot | null;
    if (!state) {
      try {
        await stub.createLedger(subscription.id, subscription.quota_bytes, expiresAtMs);
      } catch {
        // A concurrent retry may have initialized the deterministic object.
        // Re-read and verify rather than treating an "already initialized"
        // response as proof of identity.
      }
      state = await stub.getState() as LedgerStateSnapshot | null;
    }
  } catch {
    await setRegistryDiagnostic(
      env.DB,
      subscription.id,
      input.nowMs,
      "reconciling",
      "do_unavailable"
    );
    return {
      status: "pending",
      subscriptionId: subscription.id,
      code: "durable_object_unavailable"
    };
  }

  if (!state) {
    await setRegistryDiagnostic(
      env.DB,
      subscription.id,
      input.nowMs,
      "reconciling",
      "do_state_unavailable"
    );
    return {
      status: "pending",
      subscriptionId: subscription.id,
      code: "durable_object_unavailable"
    };
  }

  if (state.subscriptionId !== subscription.id) {
    await setRegistryDiagnostic(
      env.DB,
      subscription.id,
      input.nowMs,
      "quarantined",
      "ledger_identity_mismatch"
    );
    return { status: "rejected", code: "ledger_identity_mismatch" };
  }

  if (state.limitBytes !== subscription.quota_bytes ||
      state.expiresAtMs !== expiresAtMs ||
      state.status !== "active") {
    await setRegistryDiagnostic(
      env.DB,
      subscription.id,
      input.nowMs,
      "quarantined",
      "ledger_snapshot_mismatch"
    );
    return { status: "rejected", code: "ledger_snapshot_mismatch" };
  }

  const activation = await env.DB.prepare(`
    UPDATE quota_ledger_registry
       SET lifecycle_state = 'active',
           updated_at = MAX(updated_at, ?),
           last_seen_at = MAX(COALESCE(last_seen_at, 0), ?),
           diagnostic_code = NULL
     WHERE subscription_id = ?
       AND ledger_key = ?
       AND lifecycle_state IN ('provisioning', 'reconciling', 'active')
       AND EXISTS (
         SELECT 1 FROM subscriptions s
          WHERE s.id = quota_ledger_registry.subscription_id
            AND s.status = 'active'
            AND (s.starts_at IS NULL OR s.starts_at <= ?)
            AND s.expires_at = ?
            AND s.quota_bytes = ?
       )
  `).bind(
    input.nowMs,
    input.nowMs,
    subscription.id,
    ledgerKey,
    input.nowMs,
    expiresAtMs,
    subscription.quota_bytes
  ).run();

  if ((activation.meta.changes ?? 0) !== 1) {
    const current = await env.DB.prepare(`
      SELECT lifecycle_state
        FROM quota_ledger_registry
       WHERE subscription_id = ?
       LIMIT 1
    `).bind(subscription.id).first<{ lifecycle_state: string }>();
    if (current?.lifecycle_state !== "active") {
      return { status: "rejected", code: "registry_state_conflict" };
    }
  }

  return {
    status: registry.lifecycle_state === "active" ? "already_active"
      : registry.lifecycle_state === "reconciling" ? "reconciled"
      : "provisioned",
    subscriptionId: subscription.id,
    ledgerKey
  };
}
