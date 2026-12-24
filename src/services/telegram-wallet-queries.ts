export interface CustomerWalletSummary {
  walletId: string;
  currencyCode: "IRR";
  balanceIrr: number;
  status: "active" | "frozen" | "closed";
  version: number;
}

export interface CustomerDepositSummary {
  id: string;
  amountIrr: number;
  status: string;
  receiptAttached: boolean;
  createdAt: number;
  reviewedAt: number | null;
  rejectionReason: string | null;
}

export interface FinanceDepositQueueItem extends CustomerDepositSummary {
  customerUserId: string;
  customerName: string | null;
  customerTelegramId: string | null;
  customerNote: string | null;
}

function validateLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw new Error("invalid_finance_query_limit");
  }
}

export async function getCustomerWalletSummary(
  db: D1Database,
  userId: string
): Promise<CustomerWalletSummary> {
  const row = await db.prepare(`
    SELECT id AS walletId, currency_code AS currencyCode,
           cached_balance_irr AS balanceIrr, status, version
      FROM wallets
     WHERE user_id = ? AND currency_code = 'IRR'
  `).bind(userId).first<{
    walletId: string;
    currencyCode: string;
    balanceIrr: number;
    status: string;
    version: number;
  }>();

  if (!row) throw new Error("wallet_not_found");
  if (row.currencyCode !== "IRR" ||
      !Number.isSafeInteger(row.balanceIrr) ||
      !Number.isSafeInteger(row.version) ||
      !["active", "frozen", "closed"].includes(row.status)) {
    throw new Error("wallet_summary_invalid");
  }
  return {
    walletId: row.walletId,
    currencyCode: "IRR",
    balanceIrr: row.balanceIrr,
    status: row.status as CustomerWalletSummary["status"],
    version: row.version
  };
}

export async function listCustomerDepositRequests(
  db: D1Database,
  userId: string,
  limit: number = 5
): Promise<CustomerDepositSummary[]> {
  validateLimit(limit);
  const rows = await db.prepare(`
    SELECT id, amount_irr AS amountIrr, status,
           CASE WHEN receipt_file_id IS NULL THEN 0 ELSE 1 END AS receiptAttached,
           created_at AS createdAt, reviewed_at AS reviewedAt,
           rejection_reason AS rejectionReason
      FROM deposit_requests
     WHERE user_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT ?
  `).bind(userId, limit).all<{
    id: string;
    amountIrr: number;
    status: string;
    receiptAttached: number;
    createdAt: number;
    reviewedAt: number | null;
    rejectionReason: string | null;
  }>();

  return rows.results.map(row => ({
    ...row,
    receiptAttached: row.receiptAttached === 1
  }));
}

export async function listFinanceDepositQueue(
  db: D1Database,
  actorUserId: string,
  now: number,
  limit: number = 10
): Promise<FinanceDepositQueueItem[]> {
  validateLimit(limit);
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("invalid_finance_query_timestamp");
  }

  const allowed = await db.prepare(`
    SELECT 1 AS allowed
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN roles r ON r.id = ur.role_id AND r.code = 'finance'
      JOIN role_permissions rp ON rp.role_id = ur.role_id
      JOIN permissions p ON p.id = rp.permission_id
     WHERE u.id = ? AND u.status = 'active'
       AND ur.assigned_at <= ? AND ur.revoked_at IS NULL
       AND (ur.expires_at IS NULL OR ur.expires_at > ?)
       AND p.code = 'finance.deposits.read'
     LIMIT 1
  `).bind(actorUserId, now, now).first<{ allowed: number }>();

  if (allowed?.allowed !== 1) {
    throw new Error("deposit_queue_permission_denied");
  }

  const rows = await db.prepare(`
    SELECT d.id, d.amount_irr AS amountIrr, d.status,
           CASE WHEN d.receipt_file_id IS NULL THEN 0 ELSE 1 END AS receiptAttached,
           d.created_at AS createdAt, d.reviewed_at AS reviewedAt,
           d.rejection_reason AS rejectionReason,
           d.user_id AS customerUserId, u.display_name AS customerName,
           (SELECT ui.provider_user_id FROM user_identities ui
             WHERE ui.user_id = d.user_id AND ui.provider = 'telegram'
             LIMIT 1) AS customerTelegramId,
           d.customer_note AS customerNote
      FROM deposit_requests d
      JOIN users u ON u.id = d.user_id
     WHERE d.status IN ('submitted','under_review')
       AND EXISTS (
         SELECT 1
           FROM users actor
           JOIN user_roles ur ON ur.user_id = actor.id
           JOIN roles r ON r.id = ur.role_id AND r.code = 'finance'
           JOIN role_permissions rp ON rp.role_id = ur.role_id
           JOIN permissions p ON p.id = rp.permission_id
          WHERE actor.id = ? AND actor.status = 'active'
            AND ur.assigned_at <= ? AND ur.revoked_at IS NULL
            AND (ur.expires_at IS NULL OR ur.expires_at > ?)
            AND p.code = 'finance.deposits.read'
       )
     ORDER BY d.created_at ASC, d.id ASC
     LIMIT ?
  `).bind(actorUserId, now, now, limit).all<{
    id: string;
    amountIrr: number;
    status: string;
    receiptAttached: number;
    createdAt: number;
    reviewedAt: number | null;
    rejectionReason: string | null;
    customerUserId: string;
    customerName: string | null;
    customerTelegramId: string | null;
    customerNote: string | null;
  }>();

  return rows.results.map(row => ({
    ...row,
    receiptAttached: row.receiptAttached === 1
  }));
}


export interface FinanceDepositReceipt {
  depositRequestId: string;
  receiptFileRef: string;
  customerName: string | null;
  amountIrr: number;
}

export async function getFinanceDepositReceipt(
  db: D1Database,
  actorUserId: string,
  depositRequestId: string,
  now: number
): Promise<FinanceDepositReceipt> {
  if (!depositRequestId || depositRequestId.length > 128) {
    throw new Error("invalid_deposit_request_id");
  }
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("invalid_finance_query_timestamp");
  }

  const allowed = await db.prepare(`
    SELECT 1 AS allowed
      FROM users u
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN roles r ON r.id = ur.role_id AND r.code = 'finance'
      JOIN role_permissions rp ON rp.role_id = ur.role_id
      JOIN permissions p ON p.id = rp.permission_id
     WHERE u.id = ? AND u.status = 'active'
       AND ur.assigned_at <= ? AND ur.revoked_at IS NULL
       AND (ur.expires_at IS NULL OR ur.expires_at > ?)
       AND p.code = 'finance.deposits.read'
     LIMIT 1
  `).bind(actorUserId, now, now).first<{ allowed: number }>();

  if (allowed?.allowed !== 1) {
    throw new Error("deposit_queue_permission_denied");
  }

  const receipt = await db.prepare(`
    SELECT d.id AS depositRequestId, d.receipt_file_id AS receiptFileRef,
           d.amount_irr AS amountIrr, u.display_name AS customerName
      FROM deposit_requests d
      JOIN users u ON u.id = d.user_id
     WHERE d.id = ?
       AND EXISTS (
         SELECT 1
           FROM users actor
           JOIN user_roles ur ON ur.user_id = actor.id
           JOIN roles r ON r.id = ur.role_id AND r.code = 'finance'
           JOIN role_permissions rp ON rp.role_id = ur.role_id
           JOIN permissions p ON p.id = rp.permission_id
          WHERE actor.id = ? AND actor.status = 'active'
            AND ur.assigned_at <= ? AND ur.revoked_at IS NULL
            AND (ur.expires_at IS NULL OR ur.expires_at > ?)
            AND p.code = 'finance.deposits.read'
       )
  `).bind(depositRequestId, actorUserId, now, now).first<FinanceDepositReceipt>();

  if (!receipt) throw new Error("deposit_request_not_found");
  if (!receipt.receiptFileRef) throw new Error("deposit_receipt_not_found");
  return receipt;
}
