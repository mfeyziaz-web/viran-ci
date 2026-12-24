import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { suspendSubscription } from "../src/services/subscription-operator-transitions";

async function seedSubscriptionScenario(grantPermission: boolean) {
  const db = env.SERVICE_TEST_DB;
  const suffix = randomUUID();
  const now = Date.now();
  const ids = {
    actor: `operator-${suffix}`,
    customer: `customer-${suffix}`,
    product: `product-${suffix}`,
    productVersion: `product-version-${suffix}`,
    order: `order-${suffix}`,
    orderItem: `order-item-${suffix}`,
    subscription: `subscription-${suffix}`,
    account: `account-${suffix}`,
    worker: `worker-${suffix}`,
    assignment: `assignment-${suffix}`,
    lease: `lease-${suffix}`,
    credential: `credential-${suffix}`,
    userRole: `user-role-${suffix}`
  };

  const statements = [
    db.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      VALUES (?, 'Operator', 'active', ?, ?)
    `).bind(ids.actor, now, now),
    db.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      VALUES (?, 'Customer', 'active', ?, ?)
    `).bind(ids.customer, now, now),
    db.prepare(`
      INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind(ids.userRole, ids.actor, grantPermission ? "role-operator-v1" : "role-customer-v1", ids.actor, now),
    db.prepare(`
      INSERT INTO products (id, code, name, status, created_at, updated_at)
      VALUES (?, ?, 'Test product', 'active', ?, ?)
    `).bind(ids.product, `code-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO product_versions (
        id, product_id, version_number, quota_bytes, duration_seconds,
        price_irr, currency_code, display_quota_value, display_quota_unit,
        status, created_at
      ) VALUES (?, ?, 1, 1000000, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)
    `).bind(ids.productVersion, ids.product, now),
    db.prepare(`
      INSERT INTO orders (
        id, order_number, customer_user_id, status, currency_code,
        subtotal_irr, discount_irr, total_irr, idempotency_key, created_at
      ) VALUES (?, ?, ?, 'paid', 'IRR', 1000, 0, 1000, ?, ?)
    `).bind(ids.order, `ORD-${suffix}`, ids.customer, `order-key-${suffix}`, now),
    db.prepare(`
      INSERT INTO order_items (
        id, order_id, customer_user_id, product_id, product_version_id,
        snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds,
        snapshot_unit_price_irr, snapshot_currency_code, quantity,
        line_total_irr, created_at
      ) VALUES (?, ?, ?, ?, ?, 'Test product', 1000000, 86400, 1000,
                'IRR', 1, 1000, ?)
    `).bind(ids.orderItem, ids.order, ids.customer, ids.product, ids.productVersion, now),
    db.prepare(`
      INSERT INTO subscriptions (
        id, customer_user_id, order_item_id, status, quota_bytes, used_bytes,
        reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 1000000, 100, 0, ?, ?, ?, ?, ?)
    `).bind(ids.subscription, ids.customer, ids.orderItem, now, now + 86400000, now, now, now),
    db.prepare(`
      INSERT INTO cloudflare_accounts (
        id, label, cloudflare_account_id, status, api_token_ciphertext,
        token_key_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 'test-only-ciphertext', 1, ?, ?)
    `).bind(ids.account, `label-${suffix}`, `cf-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO workers (
        id, account_id, worker_name, status, protocol_capabilities_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'active', '{}', ?, ?)
    `).bind(ids.worker, ids.account, `worker-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO worker_assignments (
        id, subscription_id, worker_id, account_id, generation, status,
        operation_type, idempotency_key, created_at, activated_at
      ) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)
    `).bind(ids.assignment, ids.subscription, ids.worker, ids.account, `assignment-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO quota_leases (
        id, subscription_id, assignment_id, worker_id, granted_bytes,
        consumed_reported_bytes, remaining_bytes, status, idempotency_key,
        issued_at, expires_at, reporting_mode, session_id, source_instance_id,
        measurement_epoch, reporting_cutoff_at, reporting_state,
        reservation_state, reservation_held_bytes
      ) VALUES (?, ?, ?, ?, 400, 0, 400, 'active', ?, ?, ?,
        'quota_do_final', ?, ?, ?, ?, 'pending', 'held', 400)
    `).bind(ids.lease, ids.subscription, ids.assignment, ids.worker,
      `lease-${suffix}`, now, now + 3600000,
      `session-${suffix}`, `source-${suffix}`, `epoch-${suffix}`, now + 4200000),
    db.prepare(`
      INSERT INTO subscription_credentials (
        id, subscription_id, credential_type, credential_ciphertext,
        credential_key_version, credential_version, status, created_at,
        assignment_id, worker_id
      ) VALUES (?, ?, 'wireguard', 'test-encrypted-credential', 1, 1, 'active', ?, ?, ?)
    `).bind(ids.credential, ids.subscription, now, ids.assignment, ids.worker)
  ];

  if (grantPermission) {
    statements.push(db.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id, created_at)
      VALUES (
        'role-operator-v1',
        'permission-subscriptions-operations-transition-v1',
        ?
      )
    `).bind(now));
  }

  await db.batch(statements);
  return { ids, now };
}

describe("subscription operator transition service", () => {
  it("denies suspension when the actor has no active transition permission", async () => {
    const { ids, now } = await seedSubscriptionScenario(false);

    await expect(suspendSubscription(
      { DB: env.SERVICE_TEST_DB },
      {
        subscriptionId: ids.subscription,
        actorUserId: ids.actor,
        reason: "Customer support request",
        idempotencyKey: randomUUID(),
        requestedAt: now + 10
      }
    )).rejects.toThrow("subscription_transition_permission_denied");

    const row = await env.SERVICE_TEST_DB.prepare(
      "SELECT status FROM subscriptions WHERE id = ?"
    ).bind(ids.subscription).first<{ status: string }>();
    expect(row?.status).toBe("active");
  });

  it("suspends atomically, releases access, records reason and is idempotent", async () => {
    const { ids, now } = await seedSubscriptionScenario(true);
    const input = {
      subscriptionId: ids.subscription,
      actorUserId: ids.actor,
      reason: "Verified customer support request",
      idempotencyKey: randomUUID(),
      requestedAt: now + 10
    };

    const first = await suspendSubscription({ DB: env.SERVICE_TEST_DB }, input);
    expect(first.status).toBe("suspended");

    const state = await env.SERVICE_TEST_DB.prepare(`
      SELECT s.status AS subscriptionStatus,
             s.reserved_bytes AS reservedBytes,
             a.status AS assignmentStatus,
             l.status AS leaseStatus,
             l.remaining_bytes AS leaseRemainingBytes,
             l.reservation_held_bytes AS leaseReservationHeldBytes,
             c.status AS credentialStatus
        FROM subscriptions s
        JOIN worker_assignments a ON a.subscription_id = s.id
        JOIN quota_leases l ON l.subscription_id = s.id
        JOIN subscription_credentials c ON c.subscription_id = s.id
       WHERE s.id = ?
    `).bind(ids.subscription).first<{
      subscriptionStatus: string;
      reservedBytes: number;
      assignmentStatus: string;
      leaseStatus: string;
      leaseRemainingBytes: number;
      leaseReservationHeldBytes: number;
      credentialStatus: string;
    }>();

    expect(state).toEqual({
      subscriptionStatus: "suspended",
      reservedBytes: 400,
      assignmentStatus: "revoked",
      leaseStatus: "revoked",
      leaseRemainingBytes: 400,
      leaseReservationHeldBytes: 400,
      credentialStatus: "revoked"
    });

    const audit = await env.SERVICE_TEST_DB.prepare(
      "SELECT actor_user_id AS actor, reason FROM audit_logs WHERE id = ?"
    ).bind(first.auditId).first<{ actor: string; reason: string }>();
    expect(audit).toEqual({
      actor: ids.actor,
      reason: input.reason
    });

    const second = await suspendSubscription({ DB: env.SERVICE_TEST_DB }, input);
    expect(second).toEqual({
      status: "already_suspended",
      subscriptionId: ids.subscription,
      auditId: first.auditId
    });

    await expect(suspendSubscription(
      { DB: env.SERVICE_TEST_DB },
      { ...input, reason: "A different reason" }
    )).rejects.toThrow("subscription_suspend_idempotency_conflict");

    const auditCount = await env.SERVICE_TEST_DB.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE target_id = ? AND action = 'subscriptions.suspend'"
    ).bind(ids.subscription).first<{ count: number }>();
    expect(auditCount?.count).toBe(1);
  });
});
