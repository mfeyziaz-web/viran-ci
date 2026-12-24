import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ensureCustomerWallet } from "../src/services/wallet-deposits";
import { checkoutWithWallet } from "../src/services/wallet-checkout";

async function seedCustomerWithBalance(balanceIrr: number) {
  const db = env.SERVICE_TEST_DB;
  const suffix = randomUUID();
  const now = Date.now();
  const userId = "checkout-customer-" + suffix;
  await db.batch([
    db.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      VALUES (?, 'Checkout Customer', 'active', ?, ?)
    `).bind(userId, now, now),
    db.prepare(`
      INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at)
      VALUES (?, ?, 'role-customer-v1', ?, ?)
    `).bind("checkout-role-" + suffix, userId, userId, now)
  ]);
  const wallet = await ensureCustomerWallet({ DB: db }, {
    userId, requestedAt: now + 1
  });
  if (balanceIrr > 0) {
    const cashId = "checkout-cash-" + suffix;
    const transactionId = "checkout-opening-" + suffix;
    await db.batch([
      db.prepare(`
        INSERT INTO ledger_accounts
          (id, code, account_type, owner_user_id, currency_code, system_code, created_at)
        VALUES (?, ?, 'asset', NULL, 'IRR', ?, ?)
      `).bind(cashId, "CHECKOUT-CASH-" + suffix, "checkout_cash_" + suffix, now + 2),
      db.prepare(`
        INSERT INTO ledger_transactions (
          id, transaction_type, status, currency_code, reference_type, reference_id,
          idempotency_key, request_hash, actor_user_id, actor_type, created_at
        ) VALUES (?, 'opening_balance', 'draft', 'IRR', 'test_seed', ?, ?, ?, NULL, 'system', ?)
      `).bind(transactionId, userId, transactionId, "seed:" + suffix, now + 2),
      db.prepare(`
        INSERT INTO ledger_entries
          (id, transaction_id, account_id, side, amount_irr, created_at)
        VALUES (?, ?, ?, 'debit', ?, ?)
      `).bind("checkout-seed-debit-" + suffix, transactionId, cashId, balanceIrr, now + 2),
      db.prepare(`
        INSERT INTO ledger_entries
          (id, transaction_id, account_id, side, amount_irr, created_at)
        VALUES (?, ?, ?, 'credit', ?, ?)
      `).bind("checkout-seed-credit-" + suffix, transactionId,
        (await db.prepare("SELECT ledger_account_id FROM wallets WHERE id = ?")
          .bind(wallet.walletId).first<{ ledger_account_id: string }>())!.ledger_account_id,
        balanceIrr, now + 2),
      db.prepare(`
        UPDATE ledger_transactions SET status = 'posted', posted_at = ?
         WHERE id = ? AND status = 'draft'
      `).bind(now + 2, transactionId)
    ]);
  }
  return { userId, walletId: wallet.walletId, now };
}

async function seedProduct(priceIrr: number, status: "active" | "archived" = "active") {
  const db = env.SERVICE_TEST_DB;
  const suffix = randomUUID();
  const now = Date.now();
  const productId = "checkout-product-" + suffix;
  const versionId = "checkout-version-" + suffix;
  await db.batch([
    db.prepare(`
      INSERT INTO products (id, code, name, description, status, created_at, updated_at)
      VALUES (?, ?, 'Test VPN Product', 'Checkout test product', ?, ?, ?)
    `).bind(productId, "CHECKOUT-" + suffix, status, now, now),
    db.prepare(`
      INSERT INTO product_versions (
        id, product_id, version_number, quota_bytes, duration_seconds,
        price_irr, currency_code, display_quota_value, display_quota_unit,
        status, valid_from, valid_until, created_at
      ) VALUES (?, ?, 1, 1073741824, 2592000, ?, 'IRR', 1, 'GB',
                'active', ?, NULL, ?)
    `).bind(versionId, productId, priceIrr, now - 1000, now)
  ]);
  return { productId, versionId, now };
}

describe("wallet product checkout", () => {
  it("creates a paid order, posts one balanced debit and queues provisioning", async () => {
    const { userId, walletId, now } = await seedCustomerWithBalance(50000);
    const { productId, versionId } = await seedProduct(12000);
    const result = await checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, {
      userId, productId, idempotencyKey: randomUUID(), requestedAt: now + 10
    });

    expect(result.status).toBe("paid");
    expect(result.totalIrr).toBe(12000);
    expect(result.productVersionId).toBe(versionId);

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT o.status, o.total_irr AS totalIrr,
             w.cached_balance_irr AS balance,
             t.status AS ledgerStatus, t.transaction_type AS transactionType,
             SUM(CASE e.side WHEN 'debit' THEN e.amount_irr ELSE 0 END) AS debits,
             SUM(CASE e.side WHEN 'credit' THEN e.amount_irr ELSE 0 END) AS credits,
             (SELECT COUNT(*) FROM outbox_events x
               WHERE x.aggregate_id = o.id AND x.event_type = 'subscription.provision.requested') AS events
        FROM orders o
        JOIN wallets w ON w.user_id = o.customer_user_id
        JOIN ledger_transactions t ON t.reference_type = 'order' AND t.reference_id = o.id
        JOIN ledger_entries e ON e.transaction_id = t.id
       WHERE o.id = ?
       GROUP BY o.id, w.id, t.id
    `).bind(result.orderId).first<{
      status: string; totalIrr: number; balance: number;
      ledgerStatus: string; transactionType: string; debits: number; credits: number; events: number;
    }>();
    expect(row).toEqual({
      status: "paid", totalIrr: 12000, balance: 38000,
      ledgerStatus: "posted", transactionType: "purchase_debit",
      debits: 12000, credits: 12000, events: 1
    });

    const item = await env.SERVICE_TEST_DB.prepare(`
      SELECT product_id AS productId, product_version_id AS versionId,
             snapshot_title AS title, snapshot_unit_price_irr AS priceIrr
        FROM order_items WHERE order_id = ?
    `).bind(result.orderId).first<{
      productId: string; versionId: string; title: string; priceIrr: number;
    }>();
    expect(item).toEqual({
      productId, versionId, title: "Test VPN Product", priceIrr: 12000
    });
    expect(walletId).toBeTruthy();
    expect(result.provisioningEventId).toBe("outbox-provision-" + result.orderId);
  });

  it("returns the same order on retry without a second debit", async () => {
    const { userId, now } = await seedCustomerWithBalance(30000);
    const { productId } = await seedProduct(9000);
    const idempotencyKey = randomUUID();
    const input = { userId, productId, idempotencyKey, requestedAt: now + 10 };
    const first = await checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, input);
    const retry = await checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, {
      ...input, requestedAt: now + 20
    });
    expect(first.orderId).toBe(retry.orderId);
    expect(retry.status).toBe("already_paid");

    const count = await env.SERVICE_TEST_DB.prepare(`
      SELECT COUNT(*) AS count FROM ledger_transactions
       WHERE reference_type = 'order' AND reference_id = ?
         AND transaction_type = 'purchase_debit' AND status = 'posted'
    `).bind(first.orderId).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("rejects reuse of the same idempotency key for a different product", async () => {
    const { userId, now } = await seedCustomerWithBalance(50000);
    const firstProduct = await seedProduct(7000);
    const secondProduct = await seedProduct(8000);
    const idempotencyKey = randomUUID();
    await checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, {
      userId, productId: firstProduct.productId, idempotencyKey, requestedAt: now + 10
    });
    await expect(checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, {
      userId, productId: secondProduct.productId, idempotencyKey, requestedAt: now + 20
    })).rejects.toThrow("checkout_idempotency_conflict");
  });

  it("does not create an order or debit the wallet when funds are insufficient", async () => {
    const { userId, walletId, now } = await seedCustomerWithBalance(5000);
    const { productId } = await seedProduct(9000);
    await expect(checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, {
      userId, productId, idempotencyKey: randomUUID(), requestedAt: now + 10
    })).rejects.toThrow("checkout_insufficient_funds");

    const wallet = await env.SERVICE_TEST_DB.prepare(
      "SELECT cached_balance_irr AS balance FROM wallets WHERE id = ?"
    ).bind(walletId).first<{ balance: number }>();
    const orders = await env.SERVICE_TEST_DB.prepare(
      "SELECT COUNT(*) AS count FROM orders WHERE customer_user_id = ?"
    ).bind(userId).first<{ count: number }>();
    expect(wallet?.balance).toBe(5000);
    expect(orders?.count).toBe(0);
  });

  it("does not sell an archived product", async () => {
    const { userId, now } = await seedCustomerWithBalance(50000);
    const { productId } = await seedProduct(9000, "archived");
    await expect(checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, {
      userId, productId, idempotencyKey: randomUUID(), requestedAt: now + 10
    })).rejects.toThrow("checkout_product_unavailable");
  });

  it("serializes concurrent retries into one order and one wallet debit", async () => {
    const { userId, now } = await seedCustomerWithBalance(25000);
    const { productId } = await seedProduct(11000);
    const input = { userId, productId, idempotencyKey: randomUUID(), requestedAt: now + 10 };
    const results = await Promise.all([
      checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, input),
      checkoutWithWallet({ DB: env.SERVICE_TEST_DB }, input)
    ]);
    expect(results[0].orderId).toBe(results[1].orderId);

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT w.cached_balance_irr AS balance,
             (SELECT COUNT(*) FROM orders WHERE customer_user_id = ?) AS orderCount,
             (SELECT COUNT(*) FROM ledger_transactions
               WHERE reference_type = 'order' AND reference_id = ?
                 AND transaction_type = 'purchase_debit' AND status = 'posted') AS debitCount
        FROM wallets w WHERE w.user_id = ?
    `).bind(userId, results[0].orderId, userId).first<{
      balance: number; orderCount: number; debitCount: number;
    }>();
    expect(row).toEqual({ balance: 14000, orderCount: 1, debitCount: 1 });
  });
});
