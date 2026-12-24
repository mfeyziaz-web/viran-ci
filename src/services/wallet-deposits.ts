export interface WalletDepositEnv {
  DB: D1Database;
}

export interface EnsureWalletRequest {
  userId: string;
  requestedAt: number;
}

export interface SubmitDepositRequest {
  userId: string;
  amountIrr: number;
  idempotencyKey: string;
  requestedAt: number;
  receiptFileId?: string | null;
  customerNote?: string | null;
}

export interface ReviewDepositRequest {
  depositRequestId: string;
  actorUserId: string;
  decision: "approve" | "reject";
  reason: string;
  idempotencyKey: string;
  requestedAt: number;
}

export type WalletResult = { walletId: string; status: "created" | "already_exists" };
export type DepositResult =
  | { depositRequestId: string; status: "submitted" | "already_submitted" };
export type DepositReviewResult =
  | { depositRequestId: string; status: "approved" | "rejected" | "already_decided" };

const MAX_IRR = Number.MAX_SAFE_INTEGER;

function validateTimestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("invalid_financial_timestamp");
  }
}

function validateId(value: string, code: string): void {
  if (typeof value !== "string" || value.trim().length < 1 || value.length > 128) {
    throw new Error(code);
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
  permissionCode: string,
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
       AND p.code = ?
     LIMIT 1
  `).bind(actorUserId, now, now, permissionCode).first<{ allowed: number }>();
  return row?.allowed === 1;
}

export async function ensureCustomerWallet(
  env: WalletDepositEnv,
  input: EnsureWalletRequest
): Promise<WalletResult> {
  validateId(input.userId, "invalid_wallet_user_id");
  validateTimestamp(input.requestedAt);

  const existing = await env.DB.prepare(
    "SELECT id FROM wallets WHERE user_id = ? AND currency_code = 'IRR'"
  ).bind(input.userId).first<{ id: string }>();
  if (existing) return { walletId: existing.id, status: "already_exists" };

  const user = await env.DB.prepare(
    "SELECT id FROM users WHERE id = ? AND status = 'active'"
  ).bind(input.userId).first<{ id: string }>();
  if (!user) throw new Error("wallet_user_not_active");

  const walletId = await stableId("wallet", input.userId + ":IRR");
  const accountId = await stableId("ledger-wallet", input.userId + ":IRR");
  const accountCode = "WALLET-" + (await stableId("acct", input.userId)).slice(-24).toUpperCase();

  await env.DB.batch([
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_accounts
        (id, code, account_type, owner_user_id, currency_code, system_code, created_at)
      SELECT ?, ?, 'liability', id, 'IRR', NULL, ?
        FROM users WHERE id = ? AND status = 'active'
    `).bind(accountId, accountCode, input.requestedAt, input.userId),
    env.DB.prepare(`
      INSERT OR IGNORE INTO wallets
        (id, user_id, ledger_account_id, currency_code, status,
         cached_balance_irr, version, created_at, updated_at)
      SELECT ?, ?, ?, 'IRR', 'active', 0, 0, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM ledger_accounts
          WHERE id = ? AND owner_user_id = ? AND currency_code = 'IRR'
       )
    `).bind(walletId, input.userId, accountId, input.requestedAt,
      input.requestedAt, accountId, input.userId)
  ]);

  const created = await env.DB.prepare(
    "SELECT id FROM wallets WHERE user_id = ? AND currency_code = 'IRR'"
  ).bind(input.userId).first<{ id: string }>();
  if (!created) throw new Error("wallet_creation_failed");
  return {
    walletId: created.id,
    status: created.id === walletId ? "created" : "already_exists"
  };
}

export async function submitManualDeposit(
  env: WalletDepositEnv,
  input: SubmitDepositRequest
): Promise<DepositResult> {
  validateId(input.userId, "invalid_deposit_user_id");
  validateId(input.idempotencyKey, "invalid_deposit_idempotency_key");
  validateTimestamp(input.requestedAt);
  if (!Number.isSafeInteger(input.amountIrr) || input.amountIrr <= 0 ||
      input.amountIrr > MAX_IRR) {
    throw new Error("invalid_deposit_amount");
  }
  if (input.receiptFileId != null &&
      (typeof input.receiptFileId !== "string" || input.receiptFileId.length > 512)) {
    throw new Error("invalid_deposit_receipt");
  }
  if (input.customerNote != null &&
      (typeof input.customerNote !== "string" || input.customerNote.trim().length > 500)) {
    throw new Error("invalid_deposit_note");
  }

  const wallet = await ensureCustomerWallet(env, {
    userId: input.userId,
    requestedAt: input.requestedAt
  });
  const depositId = await stableId("deposit", input.userId + ":" + input.idempotencyKey);
  const requestHash = await stableId("request", JSON.stringify({
    userId: input.userId,
    walletId: wallet.walletId,
    amountIrr: input.amountIrr,
    receiptFileId: input.receiptFileId ?? null,
    customerNote: input.customerNote?.trim() ?? null
  }));

  const existing = await env.DB.prepare(`
    SELECT id, user_id AS userId, wallet_id AS walletId, amount_irr AS amountIrr,
           receipt_file_id AS receiptFileId, customer_note AS customerNote
      FROM deposit_requests WHERE id = ?
  `).bind(depositId).first<{
    id: string; userId: string; walletId: string; amountIrr: number;
    receiptFileId: string | null; customerNote: string | null;
  }>();
  if (existing) {
    const same = existing.userId === input.userId &&
      existing.walletId === wallet.walletId &&
      existing.amountIrr === input.amountIrr &&
      existing.receiptFileId === (input.receiptFileId ?? null) &&
      existing.customerNote === (input.customerNote?.trim() ?? null);
    if (!same) throw new Error("deposit_idempotency_conflict");
    return { depositRequestId: depositId, status: "already_submitted" };
  }

  const result = await env.DB.prepare(`
    INSERT OR IGNORE INTO deposit_requests (
      id, user_id, wallet_id, amount_irr, currency_code, status,
      receipt_file_id, customer_note, created_at, updated_at
    )
    SELECT ?, ?, ?, ?, 'IRR', 'submitted', ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')
       AND EXISTS (SELECT 1 FROM wallets WHERE id = ? AND user_id = ? AND status = 'active')
  `).bind(
    depositId, input.userId, wallet.walletId, input.amountIrr,
    input.receiptFileId ?? null, input.customerNote?.trim() ?? null,
    input.requestedAt, input.requestedAt, input.userId, wallet.walletId, input.userId
  ).run();

  const persisted = await env.DB.prepare(`
    SELECT id, user_id AS userId, wallet_id AS walletId, amount_irr AS amountIrr,
           receipt_file_id AS receiptFileId, customer_note AS customerNote
      FROM deposit_requests WHERE id = ?
  `).bind(depositId).first<{
    id: string; userId: string; walletId: string; amountIrr: number;
    receiptFileId: string | null; customerNote: string | null;
  }>();
  if (!persisted) throw new Error("deposit_submission_failed");
  const matches = persisted.userId === input.userId &&
    persisted.walletId === wallet.walletId &&
    persisted.amountIrr === input.amountIrr &&
    persisted.receiptFileId === (input.receiptFileId ?? null) &&
    persisted.customerNote === (input.customerNote?.trim() ?? null);
  if (!matches) throw new Error("deposit_idempotency_conflict");
  return {
    depositRequestId: depositId,
    status: result.meta.changes === 1 ? "submitted" : "already_submitted"
  };
}

export async function reviewManualDeposit(
  env: WalletDepositEnv,
  input: ReviewDepositRequest
): Promise<DepositReviewResult> {
  validateId(input.depositRequestId, "invalid_deposit_request_id");
  validateId(input.actorUserId, "invalid_deposit_reviewer_id");
  validateId(input.idempotencyKey, "invalid_deposit_review_idempotency_key");
  validateTimestamp(input.requestedAt);
  if (input.reason.trim().length < 3 || input.reason.trim().length > 500) {
    throw new Error("invalid_deposit_review_reason");
  }
  if (input.decision !== "approve" && input.decision !== "reject") {
    throw new Error("invalid_deposit_review_decision");
  }

  const auditId = await stableId(
    "audit-deposit-review",
    input.depositRequestId + ":" + input.actorUserId + ":" + input.idempotencyKey
  );
  const requestHash = await stableId("review", JSON.stringify({
    depositRequestId: input.depositRequestId,
    actorUserId: input.actorUserId,
    decision: input.decision,
    reason: input.reason.trim()
  }));

  if (!await hasPermission(env.DB, input.actorUserId, "finance.deposits.review", input.requestedAt)) {
    throw new Error("deposit_review_permission_denied");
  }

  const prior = await env.DB.prepare(`
    SELECT id, actor_user_id AS actorUserId, reason, metadata_json AS metadataJson
      FROM audit_logs
     WHERE id = ? AND action = 'finance.deposit.review'
       AND target_type = 'deposit_request' AND target_id = ?
  `).bind(auditId, input.depositRequestId).first<{
    id: string; actorUserId: string; reason: string | null; metadataJson: string | null;
  }>();
  if (prior) {
    const metadata = prior.metadataJson ? JSON.parse(prior.metadataJson) as {
      idempotency_key?: string; request_hash?: string; decision?: string;
    } : {};
    if (prior.actorUserId !== input.actorUserId ||
        prior.reason !== input.reason.trim() ||
        metadata.idempotency_key !== input.idempotencyKey ||
        metadata.request_hash !== requestHash || metadata.decision !== input.decision) {
      throw new Error("deposit_review_idempotency_conflict");
    }
    const current = await env.DB.prepare(
      "SELECT status FROM deposit_requests WHERE id = ?"
    ).bind(input.depositRequestId).first<{ status: string }>();
    if (current?.status !== (input.decision === "approve" ? "approved" : "rejected")) {
      throw new Error("deposit_review_state_mismatch");
    }
    return { depositRequestId: input.depositRequestId, status: "already_decided" };
  }

  const deposit = await env.DB.prepare(`
    SELECT d.user_id AS userId, d.wallet_id AS walletId, d.amount_irr AS amountIrr,
           d.status, w.ledger_account_id AS walletAccountId
      FROM deposit_requests d
      JOIN wallets w ON w.id = d.wallet_id AND w.user_id = d.user_id
     WHERE d.id = ?
  `).bind(input.depositRequestId).first<{
    userId: string; walletId: string; amountIrr: number;
    status: string; walletAccountId: string;
  }>();
  if (!deposit) throw new Error("deposit_request_not_found");
  if (deposit.status !== "submitted" && deposit.status !== "under_review") {
    throw new Error("deposit_request_not_reviewable");
  }

  if (input.decision === "reject") {
    const results = await env.DB.batch([
      env.DB.prepare(`
        UPDATE deposit_requests
           SET status = 'under_review', reviewed_by = ?, reviewed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'submitted'
           AND EXISTS (
           SELECT 1
             FROM users u
             JOIN user_roles ur ON ur.user_id = u.id
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p ON p.id = rp.permission_id
            WHERE u.id = ?
              AND u.status = 'active'
              AND ur.assigned_at <= ?
              AND ur.revoked_at IS NULL
              AND (ur.expires_at IS NULL OR ur.expires_at > ?)
              AND p.code = 'finance.deposits.review'
         )
      `).bind(input.actorUserId, input.requestedAt, input.requestedAt, input.depositRequestId,
        input.actorUserId, input.requestedAt, input.requestedAt),
      env.DB.prepare(`
        UPDATE deposit_requests
           SET status = 'rejected', reviewed_by = ?, reviewed_at = ?,
               rejection_reason = ?, updated_at = ?
         WHERE id = ? AND status = 'under_review'
           AND EXISTS (
           SELECT 1
             FROM users u
             JOIN user_roles ur ON ur.user_id = u.id
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p ON p.id = rp.permission_id
            WHERE u.id = ?
              AND u.status = 'active'
              AND ur.assigned_at <= ?
              AND ur.revoked_at IS NULL
              AND (ur.expires_at IS NULL OR ur.expires_at > ?)
              AND p.code = 'finance.deposits.review'
         )
      `).bind(input.actorUserId, input.requestedAt, input.reason.trim(),
        input.requestedAt, input.depositRequestId, input.actorUserId,
        input.requestedAt, input.requestedAt),
      env.DB.prepare(`
        INSERT INTO audit_logs
          (id, actor_user_id, action, target_type, target_id, reason, metadata_json, created_at)
        SELECT ?, ?, 'finance.deposit.review', 'deposit_request', ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM deposit_requests WHERE id = ? AND status = 'rejected')
      `).bind(auditId, input.actorUserId, input.depositRequestId, input.reason.trim(),
        JSON.stringify({ idempotency_key: input.idempotencyKey, request_hash: requestHash, decision: "reject" }),
        input.requestedAt, input.depositRequestId)
    ]);
    if (results.length !== 3 || results[1]?.meta.changes !== 1 || results[2]?.meta.changes !== 1) {
      throw new Error("deposit_rejection_not_applied");
    }
    return { depositRequestId: input.depositRequestId, status: "rejected" };
  }

  const transactionId = await stableId("ledger-deposit", input.depositRequestId);
  const bankAccountId = "ledger-system-bank-cash-v1";
  const results = await env.DB.batch([
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_accounts
        (id, code, account_type, owner_user_id, currency_code, system_code, created_at)
      SELECT ?, 'SYSTEM-BANK-CASH', 'asset', NULL, 'IRR', 'bank_cash', ?
       WHERE EXISTS (
         SELECT 1
           FROM users u
           JOIN user_roles ur ON ur.user_id = u.id
           JOIN role_permissions rp ON rp.role_id = ur.role_id
           JOIN permissions p ON p.id = rp.permission_id
          WHERE u.id = ?
            AND u.status = 'active'
            AND ur.assigned_at <= ?
            AND ur.revoked_at IS NULL
            AND (ur.expires_at IS NULL OR ur.expires_at > ?)
            AND p.code = 'finance.deposits.review'
       )
    `).bind(bankAccountId, input.requestedAt, input.actorUserId,
      input.requestedAt, input.requestedAt),
    env.DB.prepare(`
      UPDATE deposit_requests
         SET status = 'under_review', reviewed_by = ?, reviewed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'submitted'
         AND EXISTS (
           SELECT 1
             FROM users u
             JOIN user_roles ur ON ur.user_id = u.id
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p ON p.id = rp.permission_id
            WHERE u.id = ?
              AND u.status = 'active'
              AND ur.assigned_at <= ?
              AND ur.revoked_at IS NULL
              AND (ur.expires_at IS NULL OR ur.expires_at > ?)
              AND p.code = 'finance.deposits.review'
         )
    `).bind(input.actorUserId, input.requestedAt, input.requestedAt, input.depositRequestId,
      input.actorUserId, input.requestedAt, input.requestedAt),
    env.DB.prepare(`
      INSERT OR IGNORE INTO ledger_transactions (
        id, transaction_type, status, currency_code, reference_type, reference_id,
        idempotency_key, request_hash, actor_user_id, actor_type, reason, created_at
      )
      SELECT ?, 'deposit_credit', 'draft', 'IRR', 'deposit_request', ?, ?, ?, ?, 'admin', ?, ?
       WHERE EXISTS (
         SELECT 1 FROM deposit_requests
          WHERE id = ? AND status = 'under_review' AND reviewed_by = ?
       )
         AND EXISTS (SELECT 1 FROM ledger_accounts WHERE id = ? AND system_code = 'bank_cash')
         AND EXISTS (
           SELECT 1
             FROM users u
             JOIN user_roles ur ON ur.user_id = u.id
             JOIN role_permissions rp ON rp.role_id = ur.role_id
             JOIN permissions p ON p.id = rp.permission_id
            WHERE u.id = ?
              AND u.status = 'active'
              AND ur.assigned_at <= ?
              AND ur.revoked_at IS NULL
              AND (ur.expires_at IS NULL OR ur.expires_at > ?)
              AND p.code = 'finance.deposits.review'
         )
    `).bind(transactionId, input.depositRequestId, "deposit:" + input.depositRequestId + ":credit:v1",
      requestHash, input.actorUserId, input.reason.trim(), input.requestedAt,
      input.depositRequestId, input.actorUserId, bankAccountId,
      input.actorUserId, input.requestedAt, input.requestedAt),
    env.DB.prepare(`
      INSERT INTO ledger_entries (id, transaction_id, account_id, side, amount_irr, created_at)
      SELECT ?, ?, ?, 'debit', ?, ?
       WHERE EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ? AND status = 'draft')
    `).bind(await stableId("entry-bank", input.depositRequestId), transactionId,
      bankAccountId, deposit.amountIrr, input.requestedAt, transactionId),
    env.DB.prepare(`
      INSERT INTO ledger_entries (id, transaction_id, account_id, side, amount_irr, created_at)
      SELECT ?, ?, ?, 'credit', ?, ?
       WHERE EXISTS (SELECT 1 FROM ledger_transactions WHERE id = ? AND status = 'draft')
    `).bind(await stableId("entry-wallet", input.depositRequestId), transactionId,
      deposit.walletAccountId, deposit.amountIrr, input.requestedAt, transactionId),
    env.DB.prepare(`
      UPDATE ledger_transactions
         SET status = 'posted', posted_at = ?
       WHERE id = ? AND status = 'draft'
         AND EXISTS (SELECT 1 FROM ledger_entries WHERE transaction_id = ?)
    `).bind(input.requestedAt, transactionId, transactionId),
    env.DB.prepare(`
      INSERT INTO audit_logs
        (id, actor_user_id, action, target_type, target_id, reason, metadata_json, created_at)
      SELECT ?, ?, 'finance.deposit.review', 'deposit_request', ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM deposit_requests WHERE id = ? AND status = 'approved')
    `).bind(auditId, input.actorUserId, input.depositRequestId, input.reason.trim(),
      JSON.stringify({ idempotency_key: input.idempotencyKey, request_hash: requestHash, decision: "approve" }),
      input.requestedAt, input.depositRequestId)
  ]);

  if (results.length !== 7) {
    throw new Error("deposit_approval_not_applied");
  }
  const applied = await env.DB.prepare(`
    SELECT d.status, d.ledger_transaction_id AS transactionId,
           t.status AS transactionStatus,
           (SELECT COUNT(*) FROM audit_logs a
             WHERE a.id = ? AND a.action = 'finance.deposit.review'
               AND a.target_type = 'deposit_request' AND a.target_id = d.id) AS auditCount
      FROM deposit_requests d
      LEFT JOIN ledger_transactions t ON t.id = d.ledger_transaction_id
     WHERE d.id = ?
  `).bind(auditId, input.depositRequestId).first<{
    status: string; transactionId: string | null;
    transactionStatus: string | null; auditCount: number;
  }>();
  if (applied?.status !== "approved" ||
      applied.transactionId !== transactionId ||
      applied.transactionStatus !== "posted" ||
      applied.auditCount !== 1) {
    throw new Error("deposit_approval_not_applied");
  }
  return { depositRequestId: input.depositRequestId, status: "approved" };
}
