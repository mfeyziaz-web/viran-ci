export interface WalletCheckoutEnv {
  DB: D1Database;
}

export interface CheckoutRequest {
  userId: string;
  productId: string;
  idempotencyKey: string;
  requestedAt: number;
}

export interface CheckoutResult {
  orderId: string;
  orderNumber: string;
  status: "paid" | "already_paid";
  totalIrr: number;
  productVersionId: string;
  provisioningEventId: string;
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const SALES_ACCOUNT_ID = "ledger-system-product-sales-v1";

function validateId(value: string, code: string): void {
  if (typeof value !== "string" || value.trim().length < 1 || value.length > 128) {
    throw new Error(code);
  }
}

function validateTimestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("invalid_checkout_timestamp");
  }
}

async function stableId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `${prefix}-${hex.slice(0, 40)}`;
}

export async function checkoutWithWallet(
  env: WalletCheckoutEnv,
  input: CheckoutRequest
): Promise<CheckoutResult> {
  validateId(input.userId, "invalid_checkout_user_id");
  validateId(input.productId, "invalid_checkout_product_id");
  validateId(input.idempotencyKey, "invalid_checkout_idempotency_key");
  validateTimestamp(input.requestedAt);

  const orderId = await stableId("order", input.userId + ":" + input.idempotencyKey);
  const orderNumber = "VIR-" + (await stableId("number", orderId)).slice(-12).toUpperCase();
  const orderItemId = await stableId("order-item", orderId);
  const transactionId = await stableId("ledger-purchase", orderId);
  const walletEntryId = await stableId("entry-purchase-wallet", orderId);
  const salesEntryId = await stableId("entry-purchase-sales", orderId);
  const auditId = await stableId("audit-purchase", orderId);
  const ledgerIdempotencyKey = "purchase:" + orderId + ":v1";
  const requestHash = await stableId("purchase-request", JSON.stringify({
    userId: input.userId,
    productId: input.productId,
    idempotencyKey: input.idempotencyKey
  }));

  const existing = await env.DB.prepare(`
    SELECT o.id AS orderId, o.order_number AS orderNumber, o.status,
           o.total_irr AS totalIrr, oi.product_id AS productId,
           oi.product_version_id AS productVersionId
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
     WHERE o.customer_user_id = ? AND o.idempotency_key = ?
  `).bind(input.userId, input.idempotencyKey).first<{
    orderId: string;
    orderNumber: string;
    status: string;
    totalIrr: number;
    productId: string;
    productVersionId: string;
  }>();

  if (existing) {
    if (existing.productId !== input.productId) {
      throw new Error("checkout_idempotency_conflict");
    }
    if (!["paid", "provisioning", "completed"].includes(existing.status)) {
      throw new Error("checkout_existing_order_not_paid");
    }
    const event = await env.DB.prepare(
      "SELECT id FROM outbox_events WHERE aggregate_type = 'order' AND aggregate_id = ? AND event_type = 'subscription.provision.requested'"
    ).bind(existing.orderId).first<{ id: string }>();
    if (!event) throw new Error("checkout_provision_event_missing");
    return {
      orderId: existing.orderId,
      orderNumber: existing.orderNumber,
      status: "already_paid",
      totalIrr: Number(existing.totalIrr),
      productVersionId: existing.productVersionId,
      provisioningEventId: event.id
    };
  }

  const statements = [
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_accounts
        (id, code, account_type, owner_user_id, currency_code, system_code, created_at)
      SELECT ?, 'SYSTEM-PRODUCT-SALES', 'income', NULL, 'IRR', 'product_sales_revenue', ?
       WHERE EXISTS (
         SELECT 1
           FROM users u
           JOIN wallets w ON w.user_id = u.id
           JOIN products p ON p.id = ?
           JOIN product_versions pv ON pv.product_id = p.id
          WHERE u.id = ? AND u.status = 'active' AND w.status = 'active'
            AND p.status = 'active' AND pv.status = 'active'
            AND pv.price_irr > 0
            AND (pv.valid_from IS NULL OR pv.valid_from <= ?)
            AND (pv.valid_until IS NULL OR pv.valid_until > ?)
       )
    `).bind(SALES_ACCOUNT_ID, input.requestedAt, input.productId,
      input.userId, input.requestedAt, input.requestedAt),
    env.DB.prepare(`
      INSERT OR IGNORE INTO orders (
        id, order_number, customer_user_id, status, currency_code,
        subtotal_irr, discount_irr, total_irr, idempotency_key, created_at
      )
      SELECT ?, ?, u.id, 'pending_payment', 'IRR',
             pv.price_irr, 0, pv.price_irr, ?, ?
        FROM users u
        JOIN wallets w ON w.user_id = u.id AND w.status = 'active'
        JOIN products p ON p.id = ? AND p.status = 'active'
        JOIN product_versions pv ON pv.product_id = p.id AND pv.status = 'active'
       WHERE u.id = ? AND u.status = 'active'
         AND pv.price_irr > 0
         AND (pv.valid_from IS NULL OR pv.valid_from <= ?)
         AND (pv.valid_until IS NULL OR pv.valid_until > ?)
         AND w.cached_balance_irr >= pv.price_irr
         AND EXISTS (
           SELECT 1 FROM ledger_accounts
            WHERE id = ? AND system_code = 'product_sales_revenue'
              AND account_type = 'income' AND status = 'active'
         )
    `).bind(orderId, orderNumber, input.idempotencyKey, input.requestedAt,
      input.productId, input.userId, input.requestedAt, input.requestedAt, SALES_ACCOUNT_ID),
    env.DB.prepare(`
      INSERT OR IGNORE INTO order_items (
        id, order_id, customer_user_id, product_id, product_version_id,
        snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds,
        snapshot_unit_price_irr, snapshot_currency_code, quantity,
        line_total_irr, created_at
      )
      SELECT ?, o.id, o.customer_user_id, p.id, pv.id,
             p.name, pv.quota_bytes, pv.duration_seconds,
             pv.price_irr, 'IRR', 1, pv.price_irr, ?
        FROM orders o
        JOIN products p ON p.id = ? AND p.status = 'active'
        JOIN product_versions pv ON pv.product_id = p.id AND pv.status = 'active'
       WHERE o.id = ? AND o.status = 'pending_payment'
         AND pv.price_irr = o.total_irr
         AND (pv.valid_from IS NULL OR pv.valid_from <= ?)
         AND (pv.valid_until IS NULL OR pv.valid_until > ?)
    `).bind(orderItemId, input.requestedAt, input.productId, orderId,
      input.requestedAt, input.requestedAt),
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_transactions (
        id, transaction_type, status, currency_code, reference_type, reference_id,
        idempotency_key, request_hash, actor_user_id, actor_type, created_at
      )
      SELECT ?, 'purchase_debit', 'draft', 'IRR', 'order', ?, ?, ?, ?, 'customer', ?
       WHERE EXISTS (
         SELECT 1 FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
         WHERE o.id = ? AND o.status = 'pending_payment'
           AND o.customer_user_id = ? AND oi.product_id = ?
       )
    `).bind(transactionId, orderId, ledgerIdempotencyKey, requestHash,
      input.userId, input.requestedAt, orderId, input.userId, input.productId),
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_entries
        (id, transaction_id, account_id, side, amount_irr, created_at)
      SELECT ?, ?, w.ledger_account_id, 'debit', o.total_irr, ?
        FROM orders o
        JOIN wallets w ON w.user_id = o.customer_user_id AND w.status = 'active'
       WHERE o.id = ? AND o.status = 'pending_payment'
         AND EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ? AND status = 'draft')
    `).bind(walletEntryId, transactionId, input.requestedAt, orderId, transactionId),
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_entries
        (id, transaction_id, account_id, side, amount_irr, created_at)
      SELECT ?, ?, ?, 'credit', o.total_irr, ?
        FROM orders o
       WHERE o.id = ? AND o.status = 'pending_payment'
         AND EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ? AND status = 'draft')
    `).bind(salesEntryId, transactionId, SALES_ACCOUNT_ID,
      input.requestedAt, orderId, transactionId),
    env.DB.prepare(`
      UPDATE ledger_transactions
         SET status = 'posted', posted_at = ?
       WHERE id = ? AND status = 'draft'
         AND EXISTS (SELECT 1 FROM ledger_entries WHERE transaction_id = ?)
    `).bind(input.requestedAt, transactionId, transactionId),
    env.DB.prepare(`
      UPDATE orders
         SET status = 'paid', paid_at = ?
       WHERE id = ? AND status = 'pending_payment'
         AND EXISTS (
           SELECT 1 FROM ledger_transactions
            WHERE id = ? AND status = 'posted'
              AND transaction_type = 'purchase_debit'
              AND reference_type = 'order' AND reference_id = ?
         )
    `).bind(input.requestedAt, orderId, transactionId, orderId),
    env.DB.prepare(`
      INSERT OR IGNORE INTO audit_logs
        (id, actor_user_id, action, target_type, target_id, reason, metadata_json, created_at)
      SELECT ?, ?, 'commerce.order.paid', 'order', ?, 'Wallet checkout completed',
             json_object('product_id', ?, 'ledger_transaction_id', ?), ?
       WHERE EXISTS (SELECT 1 FROM orders WHERE id = ? AND status = 'paid')
    `).bind(auditId, input.userId, orderId, input.productId,
      transactionId, input.requestedAt, orderId)
  ];

  await env.DB.batch(statements);

  const persisted = await env.DB.prepare(`
    SELECT o.id AS orderId, o.order_number AS orderNumber, o.status,
           o.total_irr AS totalIrr, oi.product_id AS productId,
           oi.product_version_id AS productVersionId
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
     WHERE o.id = ? AND o.customer_user_id = ?
  `).bind(orderId, input.userId).first<{
    orderId: string;
    orderNumber: string;
    status: string;
    totalIrr: number;
    productId: string;
    productVersionId: string;
  }>();

  if (!persisted) {
    const wallet = await env.DB.prepare(
      "SELECT status, cached_balance_irr AS balance FROM wallets WHERE user_id = ? AND currency_code = 'IRR'"
    ).bind(input.userId).first<{ status: string; balance: number }>();
    if (!wallet || wallet.status !== "active") throw new Error("checkout_wallet_unavailable");
    const product = await env.DB.prepare(`
      SELECT pv.price_irr AS priceIrr
        FROM products p JOIN product_versions pv ON pv.product_id = p.id
       WHERE p.id = ? AND p.status = 'active' AND pv.status = 'active'
         AND (pv.valid_from IS NULL OR pv.valid_from <= ?)
         AND (pv.valid_until IS NULL OR pv.valid_until > ?)
    `).bind(input.productId, input.requestedAt, input.requestedAt)
      .first<{ priceIrr: number }>();
    if (!product) throw new Error("checkout_product_unavailable");
    if (Number(product.priceIrr) <= 0) throw new Error("checkout_free_product_not_supported");
    if (Number(wallet.balance) < Number(product.priceIrr)) {
      throw new Error("checkout_insufficient_funds");
    }
    throw new Error("checkout_not_applied");
  }

  if (persisted.productId !== input.productId) {
    throw new Error("checkout_idempotency_conflict");
  }
  if (!["paid", "provisioning", "completed"].includes(persisted.status)) {
    throw new Error("checkout_order_not_paid");
  }

  const event = await env.DB.prepare(
    "SELECT id FROM outbox_events WHERE aggregate_type = 'order' AND aggregate_id = ? AND event_type = 'subscription.provision.requested'"
  ).bind(orderId).first<{ id: string }>();
  if (!event) throw new Error("checkout_provision_event_missing");

  return {
    orderId,
    orderNumber,
    status: "paid",
    totalIrr: Number(persisted.totalIrr),
    productVersionId: persisted.productVersionId,
    provisioningEventId: event.id
  };
}
