import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { startOrderProvisioning } from "../src/services/order-operator-transitions";

async function seedOrderScenario(grantPermission: boolean) {
  const db = env.SERVICE_TEST_DB;
  const suffix = randomUUID();
  const now = Date.now();
  const ids = {
    actor: `order-operator-${suffix}`,
    customer: `order-customer-${suffix}`,
    order: `order-${suffix}`,
    product: `product-${suffix}`,
    productVersion: `product-version-${suffix}`,
    orderItem: `order-item-${suffix}`,
    walletAccount: `wallet-account-${suffix}`,
    systemAccount: `system-account-${suffix}`,
    wallet: `wallet-${suffix}`,
    transaction: `purchase-${suffix}`,
    outbox: `outbox-provision-${suffix}`,
    userRole: `order-user-role-${suffix}`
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
      INSERT INTO ledger_accounts (
        id, code, account_type, owner_user_id, currency_code, created_at
      ) VALUES (?, ?, 'liability', ?, 'IRR', ?)
    `).bind(ids.walletAccount, `wallet-${suffix}`, ids.customer, now),
    db.prepare(`
      INSERT INTO ledger_accounts (
        id, code, account_type, system_code, currency_code, created_at
      ) VALUES (?, ?, 'clearing', ?, 'IRR', ?)
    `).bind(ids.systemAccount, `clearing-${suffix}`, `test-clearing-${suffix}`, now),
    db.prepare(`
      INSERT INTO wallets (
        id, user_id, ledger_account_id, currency_code,
        cached_balance_irr, created_at, updated_at
      ) VALUES (?, ?, ?, 'IRR', 5000, ?, ?)
    `).bind(ids.wallet, ids.customer, ids.walletAccount, now, now),
    db.prepare(`
      INSERT INTO products (id, code, name, status, created_at, updated_at)
      VALUES (?, ?, 'Test subscription', 'active', ?, ?)
    `).bind(ids.product, `product-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO product_versions (
        id, product_id, version_number, quota_bytes, duration_seconds,
        price_irr, currency_code, display_quota_value, display_quota_unit,
        status, created_at
      ) VALUES (?, ?, 1, 1073741824, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)
    `).bind(ids.productVersion, ids.product, now),
    db.prepare(`
      INSERT INTO orders (
        id, order_number, customer_user_id, status, currency_code,
        subtotal_irr, discount_irr, total_irr, idempotency_key,
        created_at, paid_at
      ) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?, NULL)
    `).bind(ids.order, `ORD-${suffix}`, ids.customer, `key-${suffix}`, now),
    db.prepare(`
      INSERT INTO order_items (
        id, order_id, customer_user_id, product_id, product_version_id,
        snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds,
        snapshot_unit_price_irr, snapshot_currency_code, quantity,
        line_total_irr, created_at
      ) VALUES (?, ?, ?, ?, ?, 'Test subscription', 1073741824, 86400,
                1000, 'IRR', 1, 1000, ?)
    `).bind(ids.orderItem, ids.order, ids.customer, ids.product,
      ids.productVersion, now),
    db.prepare(`
      INSERT INTO ledger_transactions (
        id, transaction_type, status, currency_code, reference_type,
        reference_id, idempotency_key, request_hash, actor_user_id,
        actor_type, created_at, posted_at
      ) VALUES (?, 'purchase_debit', 'draft', 'IRR', 'order', ?, ?, ?,
                ?, 'customer', ?, NULL)
    `).bind(ids.transaction, ids.order, `purchase-key-${suffix}`,
      `purchase-hash-${suffix}`, ids.customer, now),
    db.prepare(`
      INSERT INTO ledger_entries (id, transaction_id, account_id, side, amount_irr, created_at)
      VALUES (?, ?, ?, 'debit', 1000, ?)
    `).bind(`debit-${suffix}`, ids.transaction, ids.walletAccount, now),
    db.prepare(`
      INSERT INTO ledger_entries (id, transaction_id, account_id, side, amount_irr, created_at)
      VALUES (?, ?, ?, 'credit', 1000, ?)
    `).bind(`credit-${suffix}`, ids.transaction, ids.systemAccount, now),
    db.prepare(`
      UPDATE ledger_transactions SET status = 'posted', posted_at = ? WHERE id = ?
    `).bind(now, ids.transaction),
    db.prepare(`
      UPDATE orders SET status = 'paid', paid_at = ? WHERE id = ? AND status = 'pending_payment'
    `).bind(now, ids.order)
  ];

  if (grantPermission) {
    statements.push(db.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id, created_at)
      VALUES (
        'role-operator-v1',
        'permission-commerce-orders-operations-transition-v1',
        ?
      )
    `).bind(now));
  }

  await db.batch(statements);
  return { ids, now };
}

describe("order operator transition service", () => {
  it("denies an operator without the scoped permission", async () => {
    const { ids, now } = await seedOrderScenario(false);
    await expect(startOrderProvisioning(
      { DB: env.SERVICE_TEST_DB },
      {
        orderId: ids.order,
        actorUserId: ids.actor,
        reason: "Verified support action",
        idempotencyKey: randomUUID(),
        requestedAt: now + 10
      }
    )).rejects.toThrow("order_transition_permission_denied");

    const order = await env.SERVICE_TEST_DB.prepare(
      "SELECT status FROM orders WHERE id = ?"
    ).bind(ids.order).first<{ status: string }>();
    expect(order?.status).toBe("paid");
  });

  it("moves paid order to provisioning with posted purchase, outbox and audit", async () => {
    const { ids, now } = await seedOrderScenario(true);
    const input = {
      orderId: ids.order,
      actorUserId: ids.actor,
      reason: "Verified support action",
      idempotencyKey: randomUUID(),
      requestedAt: now + 10
    };

    const first = await startOrderProvisioning({ DB: env.SERVICE_TEST_DB }, input);
    expect(first.status).toBe("provisioning_started");

    const state = await env.SERVICE_TEST_DB.prepare(`
      SELECT o.status AS orderStatus,
             t.status AS paymentStatus,
             e.status AS outboxStatus
        FROM orders o
        JOIN ledger_transactions t
          ON t.reference_type = 'order' AND t.reference_id = o.id
        JOIN outbox_events e ON e.aggregate_id = o.id
       WHERE o.id = ?
    `).bind(ids.order).first<{
      orderStatus: string;
      paymentStatus: string;
      outboxStatus: string;
    }>();
    expect(state).toEqual({
      orderStatus: "provisioning",
      paymentStatus: "posted",
      outboxStatus: "pending"
    });

    const audit = await env.SERVICE_TEST_DB.prepare(
      "SELECT actor_user_id AS actor, reason FROM audit_logs WHERE id = ?"
    ).bind(first.auditId).first<{ actor: string; reason: string }>();
    expect(audit).toEqual({ actor: ids.actor, reason: input.reason });

    const retry = await startOrderProvisioning({ DB: env.SERVICE_TEST_DB }, input);
    expect(retry).toEqual({
      status: "already_provisioning",
      orderId: ids.order,
      auditId: first.auditId
    });
  });

  it("rejects a paid order whose provisioning event is dead-lettered", async () => {
    const { ids, now } = await seedOrderScenario(true);
    await env.SERVICE_TEST_DB.prepare(`
      UPDATE outbox_events
         SET status = 'processing', attempt_count = 1,
             claimed_at = ?, locked_until = ?, lock_token = 'test-lock'
       WHERE aggregate_id = ? AND status = 'pending'
    `).bind(now + 1, now + 1000, ids.order).run();
    await env.SERVICE_TEST_DB.prepare(`
      UPDATE outbox_events
         SET status = 'dead', locked_until = NULL, lock_token = NULL,
             last_error_code = 'test_terminal_failure'
       WHERE aggregate_id = ? AND status = 'processing'
    `).bind(ids.order).run();

    await expect(startOrderProvisioning(
      { DB: env.SERVICE_TEST_DB },
      {
        orderId: ids.order,
        actorUserId: ids.actor,
        reason: "Verified support action",
        idempotencyKey: randomUUID(),
        requestedAt: now + 10
      }
    )).rejects.toThrow("order_requires_posted_purchase_and_provision_event");

    const order = await env.SERVICE_TEST_DB.prepare(
      "SELECT status FROM orders WHERE id = ?"
    ).bind(ids.order).first<{ status: string }>();
    expect(order?.status).toBe("paid");
  });
});