export interface OrderOperatorTransitionEnv {
  DB: D1Database;
}

export interface StartOrderProvisioningRequest {
  orderId: string;
  actorUserId: string;
  reason: string;
  idempotencyKey: string;
  requestedAt: number;
}

export type StartOrderProvisioningResult =
  | { status: "provisioning_started"; orderId: string; auditId: string }
  | { status: "already_provisioning"; orderId: string; auditId: string };

interface ExistingAudit {
  id: string;
  actorUserId: string;
  reason: string;
  metadataJson: string | null;
}

function validateRequest(input: StartOrderProvisioningRequest): void {
  if (!input.orderId || !input.actorUserId) {
    throw new Error("invalid_order_transition_identity");
  }
  if (typeof input.reason !== "string" ||
      input.reason.trim().length < 3 ||
      input.reason.trim().length > 500) {
    throw new Error("invalid_order_transition_reason");
  }
  if (!input.idempotencyKey || input.idempotencyKey.length > 128) {
    throw new Error("invalid_order_transition_idempotency_key");
  }
  if (!Number.isSafeInteger(input.requestedAt) || input.requestedAt <= 0) {
    throw new Error("invalid_order_transition_timestamp");
  }
}

async function stableId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `${prefix}-${hex.slice(0, 40)}`;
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
       AND p.code = 'commerce.orders.operations.transition'
     LIMIT 1
  `).bind(actorUserId, now, now).first<{ allowed: number }>();

  return row?.allowed === 1;
}

async function hasPostedPurchaseAndProvisionEvent(
  db: D1Database,
  orderId: string
): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS ready
      FROM orders o
     WHERE o.id = ?
       AND o.status = 'paid'
       AND EXISTS (
         SELECT 1
           FROM ledger_transactions t
           JOIN wallets w
             ON w.user_id = o.customer_user_id
            AND w.currency_code = o.currency_code
           JOIN ledger_entries e
             ON e.transaction_id = t.id
            AND e.account_id = w.ledger_account_id
          WHERE t.status = 'posted'
            AND t.transaction_type = 'purchase_debit'
            AND t.reference_type = 'order'
            AND t.reference_id = o.id
            AND t.actor_type = 'customer'
            AND t.actor_user_id = o.customer_user_id
            AND t.currency_code = o.currency_code
          GROUP BY t.id, w.ledger_account_id
         HAVING SUM(CASE e.side WHEN 'debit' THEN -e.amount_irr ELSE e.amount_irr END)
                = -o.total_irr
       )
       AND EXISTS (
         SELECT 1
           FROM outbox_events e
          WHERE e.aggregate_type = 'order'
            AND e.aggregate_id = o.id
            AND e.event_type = 'subscription.provision.requested'
            AND e.idempotency_key = 'order:' || o.id || ':provision:v1'
            AND e.status != 'dead'
       )
     LIMIT 1
  `).bind(orderId).first<{ ready: number }>();

  return row?.ready === 1;
}

export async function startOrderProvisioning(
  env: OrderOperatorTransitionEnv,
  input: StartOrderProvisioningRequest
): Promise<StartOrderProvisioningResult> {
  validateRequest(input);

  const auditId = await stableId(
    "audit-order-provision",
    `order:paid-to-provisioning:${input.orderId}:${input.actorUserId}:${input.idempotencyKey}`
  );

  const existingAudit = await env.DB.prepare(`
    SELECT id, actor_user_id AS actorUserId, reason, metadata_json AS metadataJson
      FROM audit_logs
     WHERE id = ?
       AND action = 'commerce.orders.start_provisioning'
       AND target_type = 'order'
       AND target_id = ?
  `).bind(auditId, input.orderId).first<ExistingAudit>();

  if (existingAudit) {
    const metadata = existingAudit.metadataJson
      ? JSON.parse(existingAudit.metadataJson) as { idempotency_key?: string }
      : {};
    if (existingAudit.actorUserId !== input.actorUserId ||
        existingAudit.reason !== input.reason.trim() ||
        metadata.idempotency_key !== input.idempotencyKey) {
      throw new Error("order_transition_idempotency_conflict");
    }
    const current = await env.DB.prepare(
      "SELECT status FROM orders WHERE id = ?"
    ).bind(input.orderId).first<{ status: string }>();
    if (current?.status !== "provisioning") {
      throw new Error("order_transition_audit_state_mismatch");
    }
    return {
      status: "already_provisioning",
      orderId: input.orderId,
      auditId
    };
  }

  if (!await hasPermission(env.DB, input.actorUserId, input.requestedAt)) {
    throw new Error("order_transition_permission_denied");
  }

  const order = await env.DB.prepare(
    "SELECT status FROM orders WHERE id = ?"
  ).bind(input.orderId).first<{ status: string }>();
  if (!order) throw new Error("order_not_found");
  if (order.status !== "paid") throw new Error("order_not_paid");

  if (!await hasPostedPurchaseAndProvisionEvent(env.DB, input.orderId)) {
    throw new Error("order_requires_posted_purchase_and_provision_event");
  }

  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO audit_logs (
        id, actor_user_id, action, target_type, target_id,
        reason, metadata_json, created_at
      )
      SELECT ?, ?, 'commerce.orders.start_provisioning', 'order', ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM orders WHERE id = ? AND status = 'paid'
       )
    `).bind(
      auditId,
      input.actorUserId,
      input.orderId,
      input.reason.trim(),
      JSON.stringify({ idempotency_key: input.idempotencyKey }),
      input.requestedAt,
      input.orderId
    ),
    env.DB.prepare(`
      UPDATE orders
         SET status = 'provisioning'
       WHERE id = ? AND status = 'paid'
         AND EXISTS (
           SELECT 1 FROM ledger_transactions t
            WHERE t.reference_type = 'order'
              AND t.reference_id = orders.id
              AND t.transaction_type = 'purchase_debit'
              AND t.status = 'posted'
         )
         AND EXISTS (
           SELECT 1 FROM outbox_events e
            WHERE e.aggregate_type = 'order'
              AND e.aggregate_id = orders.id
              AND e.event_type = 'subscription.provision.requested'
              AND e.idempotency_key = 'order:' || orders.id || ':provision:v1'
              AND e.status != 'dead'
         )
    `).bind(input.orderId)
  ]);

  const auditResult = results[0];
  const orderResult = results[1];
  if (!auditResult?.success || auditResult.meta.changes !== 1 ||
      !orderResult?.success || orderResult.meta.changes !== 1) {
    throw new Error("order_provisioning_transition_not_applied");
  }

  return {
    status: "provisioning_started",
    orderId: input.orderId,
    auditId
  };
}
