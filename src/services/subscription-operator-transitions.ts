export interface SubscriptionOperatorTransitionEnv {
  DB: D1Database;
}

export interface SuspendSubscriptionRequest {
  subscriptionId: string;
  actorUserId: string;
  reason: string;
  idempotencyKey: string;
  requestedAt: number;
}

export type SuspendSubscriptionResult =
  | { status: "suspended"; subscriptionId: string; auditId: string }
  | { status: "already_suspended"; subscriptionId: string; auditId: string };

interface AuditRecord {
  id: string;
  actorUserId: string;
  metadataJson: string | null;
  reason: string;
}

function validateRequest(input: SuspendSubscriptionRequest): void {
  if (!input.subscriptionId || !input.actorUserId) {
    throw new Error("invalid_subscription_suspend_identity");
  }
  if (typeof input.reason !== "string" ||
      input.reason.trim().length < 3 ||
      input.reason.trim().length > 500) {
    throw new Error("invalid_subscription_suspend_reason");
  }
  if (!input.idempotencyKey || input.idempotencyKey.length > 128) {
    throw new Error("invalid_subscription_suspend_idempotency_key");
  }
  if (!Number.isSafeInteger(input.requestedAt) || input.requestedAt <= 0) {
    throw new Error("invalid_subscription_suspend_timestamp");
  }
}

async function digestId(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `audit-subscription-suspend-${hex.slice(0, 40)}`;
}

async function hasPermission(
  db: D1Database,
  actorUserId: string,
  now: number
): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS allowed
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN role_permissions rp ON rp.role_id = ur.role_id
      JOIN permissions p ON p.id = rp.permission_id
     WHERE u.id = ?
       AND u.status = 'active'
       AND ur.assigned_at <= ?
       AND ur.revoked_at IS NULL
       AND (ur.expires_at IS NULL OR ur.expires_at > ?)
       AND p.code = 'subscriptions.operations.transition'
     LIMIT 1
  `).bind(actorUserId, now, now).first<{ allowed: number }>();

  return row?.allowed === 1;
}

export async function suspendSubscription(
  env: SubscriptionOperatorTransitionEnv,
  input: SuspendSubscriptionRequest
): Promise<SuspendSubscriptionResult> {
  validateRequest(input);

  const auditId = await digestId(
    `subscription:suspend:${input.subscriptionId}:${input.actorUserId}:${input.idempotencyKey}`
  );

  const existingAudit = await env.DB.prepare(`
    SELECT id, actor_user_id AS actorUserId, metadata_json AS metadataJson, reason
      FROM audit_logs
     WHERE id = ?
       AND action = 'subscriptions.suspend'
       AND target_type = 'subscription'
       AND target_id = ?
  `).bind(auditId, input.subscriptionId).first<AuditRecord>();

  if (existingAudit) {
    if (existingAudit.actorUserId !== input.actorUserId) {
      throw new Error("subscription_suspend_idempotency_conflict");
    }
    const metadata = existingAudit.metadataJson
      ? JSON.parse(existingAudit.metadataJson) as { idempotency_key?: string }
      : {};
    if (metadata.idempotency_key !== input.idempotencyKey ||
        existingAudit.reason !== input.reason.trim()) {
      throw new Error("subscription_suspend_idempotency_conflict");
    }
    const current = await env.DB.prepare(
      "SELECT status FROM subscriptions WHERE id = ?"
    ).bind(input.subscriptionId).first<{ status: string }>();
    if (current?.status !== "suspended") {
      throw new Error("subscription_suspend_audit_state_mismatch");
    }
    return {
      status: "already_suspended",
      subscriptionId: input.subscriptionId,
      auditId
    };
  }

  if (!await hasPermission(env.DB, input.actorUserId, input.requestedAt)) {
    throw new Error("subscription_transition_permission_denied");
  }

  const subscription = await env.DB.prepare(
    "SELECT status FROM subscriptions WHERE id = ?"
  ).bind(input.subscriptionId).first<{ status: string }>();

  if (!subscription) throw new Error("subscription_not_found");
  if (subscription.status !== "active") {
    throw new Error("subscription_not_active");
  }

  const statements = [
    env.DB.prepare(`
      UPDATE worker_assignments
         SET status = 'revoked', ended_at = COALESCE(ended_at, ?)
       WHERE subscription_id = ?
         AND status IN ('provisioning','active','draining')
    `).bind(input.requestedAt, input.subscriptionId),
    env.DB.prepare(`
      UPDATE quota_leases
         SET status = 'revoked',
             closed_at = COALESCE(closed_at, ?)
       WHERE subscription_id = ? AND status = 'active'
    `).bind(input.requestedAt, input.subscriptionId),
    env.DB.prepare(`
      UPDATE subscription_credentials
         SET status = 'revoked', revoked_at = COALESCE(revoked_at, ?)
       WHERE subscription_id = ? AND status = 'active'
    `).bind(input.requestedAt, input.subscriptionId),
    env.DB.prepare(`
      INSERT INTO audit_logs (
        id, actor_user_id, action, target_type, target_id,
        reason, metadata_json, created_at
      ) VALUES (?, ?, 'subscriptions.suspend', 'subscription', ?, ?, ?, ?)
    `).bind(
      auditId,
      input.actorUserId,
      input.subscriptionId,
      input.reason.trim(),
      JSON.stringify({ idempotency_key: input.idempotencyKey }),
      input.requestedAt
    ),
    env.DB.prepare(`
      UPDATE subscriptions
         SET status = 'suspended', updated_at = ?
       WHERE id = ? AND status = 'active'
    `).bind(input.requestedAt, input.subscriptionId)
  ];

  const results = await env.DB.batch(statements);
  const finalResult = results[results.length - 1];
  if (!finalResult?.success || finalResult.meta.changes !== 1) {
    throw new Error("subscription_suspend_transition_not_applied");
  }

  return {
    status: "suspended",
    subscriptionId: input.subscriptionId,
    auditId
  };
}
