import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ensureCustomerWallet,
  reviewManualDeposit,
  submitManualDeposit
} from "../src/services/wallet-deposits";

async function seedUsers(grantFinance: boolean) {
  const db = env.SERVICE_TEST_DB;
  const suffix = randomUUID();
  const now = Date.now();
  const customerId = "customer-" + suffix;
  const financeId = "finance-" + suffix;
  await db.batch([
    db.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      VALUES (?, 'Customer', 'active', ?, ?)
    `).bind(customerId, now, now),
    db.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      VALUES (?, 'Finance', 'active', ?, ?)
    `).bind(financeId, now, now),
    db.prepare(`
      INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at)
      VALUES (?, ?, 'role-customer-v1', ?, ?)
    `).bind("role-customer-" + suffix, customerId, customerId, now),
    db.prepare(`
      INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at)
      VALUES (?, ?, ?, ?, ?)
    `).bind("role-finance-" + suffix, financeId,
      grantFinance ? "role-finance-v1" : "role-customer-v1", financeId, now)
  ]);
  if (grantFinance) {
    await db.prepare(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id, created_at)
      VALUES ('role-finance-v1', 'permission-finance-deposits-review-v1', ?)
    `).bind(now).run();
  }
  return { customerId, financeId, now };
}

describe("wallet and manual deposit services", () => {
  it("creates one wallet under concurrent requests and returns the existing wallet", async () => {
    const { customerId, now } = await seedUsers(false);
    const input = { userId: customerId, requestedAt: now + 1 };
    const [first, second] = await Promise.all([
      ensureCustomerWallet({ DB: env.SERVICE_TEST_DB }, input),
      ensureCustomerWallet({ DB: env.SERVICE_TEST_DB }, input)
    ]);
    expect(first.walletId).toBe(second.walletId);

    const count = await env.SERVICE_TEST_DB.prepare(
      "SELECT COUNT(*) AS count FROM wallets WHERE user_id = ?"
    ).bind(customerId).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("submits a manual deposit idempotently without changing the wallet balance", async () => {
    const { customerId, now } = await seedUsers(false);
    const input = {
      userId: customerId,
      amountIrr: 250000,
      idempotencyKey: randomUUID(),
      requestedAt: now + 2,
      receiptFileId: "telegram-file-reference",
      customerNote: "Bank transfer"
    };
    const first = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, input);
    const retry = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, input);
    expect(first.status).toBe("submitted");
    expect(retry).toEqual({ ...first, status: "already_submitted" });

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT d.status, d.amount_irr AS amountIrr, w.cached_balance_irr AS balance
        FROM deposit_requests d JOIN wallets w ON w.id = d.wallet_id
       WHERE d.id = ?
    `).bind(first.depositRequestId).first<{
      status: string; amountIrr: number; balance: number;
    }>();
    expect(row).toEqual({ status: "submitted", amountIrr: 250000, balance: 0 });
  });

  it("rejects reuse of a deposit idempotency key with changed amount", async () => {
    const { customerId, now } = await seedUsers(false);
    const key = randomUUID();
    await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 1000, idempotencyKey: key, requestedAt: now + 1
    });
    await expect(submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 2000, idempotencyKey: key, requestedAt: now + 2
    })).rejects.toThrow("deposit_idempotency_conflict");
  });

  it("denies review without finance permission and leaves the request unchanged", async () => {
    const { customerId, financeId, now } = await seedUsers(false);
    const deposit = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 90000, idempotencyKey: randomUUID(), requestedAt: now + 1
    });
    await expect(reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      depositRequestId: deposit.depositRequestId,
      actorUserId: financeId,
      decision: "approve",
      reason: "Receipt checked and verified",
      idempotencyKey: randomUUID(),
      requestedAt: now + 2
    })).rejects.toThrow("deposit_review_permission_denied");

    const row = await env.SERVICE_TEST_DB.prepare(
      "SELECT status FROM deposit_requests WHERE id = ?"
    ).bind(deposit.depositRequestId).first<{ status: string }>();
    expect(row?.status).toBe("submitted");
  });

  it("does not accept a backdated review timestamp to revive an expired finance role", async () => {
    const { customerId, financeId, now } = await seedUsers(true);
    await env.SERVICE_TEST_DB.prepare(`
      UPDATE user_roles SET assigned_at = ?, expires_at = ?
       WHERE user_id = ? AND role_id = 'role-finance-v1'
    `).bind(now - 10000, now - 1, financeId).run();

    const deposit = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 64000, idempotencyKey: randomUUID(), requestedAt: now + 1
    });
    await expect(reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      depositRequestId: deposit.depositRequestId,
      actorUserId: financeId,
      decision: "approve",
      reason: "Verified transfer receipt",
      idempotencyKey: randomUUID(),
      requestedAt: now - 5000
    })).rejects.toThrow("deposit_review_permission_denied");

    const row = await env.SERVICE_TEST_DB.prepare(
      "SELECT status FROM deposit_requests WHERE id = ?"
    ).bind(deposit.depositRequestId).first<{ status: string }>();
    expect(row?.status).toBe("submitted");
  });

  it("approves a deposit with one balanced ledger posting and an idempotent audit trail", async () => {
    const { customerId, financeId, now } = await seedUsers(true);
    const deposit = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 175000, idempotencyKey: randomUUID(), requestedAt: now + 1
    });
    const input = {
      depositRequestId: deposit.depositRequestId,
      actorUserId: financeId,
      decision: "approve" as const,
      reason: "Verified bank transfer receipt",
      idempotencyKey: randomUUID(),
      requestedAt: now + 2
    };
    const first = await reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, input);
    const retry = await reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, input);
    expect(first.status).toBe("approved");
    expect(retry.status).toBe("already_decided");

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT d.status, d.ledger_transaction_id AS transactionId,
             w.cached_balance_irr AS balance, w.version
        FROM deposit_requests d JOIN wallets w ON w.id = d.wallet_id
       WHERE d.id = ?
    `).bind(deposit.depositRequestId).first<{
      status: string; transactionId: string; balance: number; version: number;
    }>();
    expect(row?.status).toBe("approved");
    expect(row?.balance).toBe(175000);
    expect(row?.version).toBe(1);

    const ledger = await env.SERVICE_TEST_DB.prepare(`
      SELECT t.status, t.transaction_type AS transactionType,
             SUM(CASE e.side WHEN 'debit' THEN e.amount_irr ELSE 0 END) AS debits,
             SUM(CASE e.side WHEN 'credit' THEN e.amount_irr ELSE 0 END) AS credits
        FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id
       WHERE t.id = ? GROUP BY t.id
    `).bind(row?.transactionId).first<{
      status: string; transactionType: string; debits: number; credits: number;
    }>();
    expect(ledger).toEqual({
      status: "posted", transactionType: "deposit_credit", debits: 175000, credits: 175000
    });
  });

  it("does not allow a different finance actor to take over an under-review rejection", async () => {
    const { customerId, financeId, now } = await seedUsers(true);
    const otherFinanceId = "finance-other-" + randomUUID();
    await env.SERVICE_TEST_DB.batch([
      env.SERVICE_TEST_DB.prepare(`
        INSERT INTO users (id, display_name, status, created_at, updated_at)
        VALUES (?, 'Other Finance', 'active', ?, ?)
      `).bind(otherFinanceId, now, now),
      env.SERVICE_TEST_DB.prepare(`
        INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at)
        VALUES (?, ?, 'role-finance-v1', ?, ?)
      `).bind("role-finance-other-" + randomUUID(), otherFinanceId, otherFinanceId, now)
    ]);
    const deposit = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 53000, idempotencyKey: randomUUID(), requestedAt: now + 1
    });
    await env.SERVICE_TEST_DB.prepare(`
      UPDATE deposit_requests
         SET status = 'under_review', reviewed_by = ?, reviewed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'submitted'
    `).bind(financeId, now + 2, now + 2, deposit.depositRequestId).run();

    await expect(reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      depositRequestId: deposit.depositRequestId,
      actorUserId: otherFinanceId,
      decision: "reject",
      reason: "Receipt does not match the transfer",
      idempotencyKey: randomUUID(),
      requestedAt: now + 3
    })).rejects.toThrow("deposit_rejection_not_applied");

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT status, reviewed_by AS reviewedBy
        FROM deposit_requests WHERE id = ?
    `).bind(deposit.depositRequestId).first<{ status: string; reviewedBy: string }>();
    expect(row).toEqual({ status: "under_review", reviewedBy: financeId });
  });

  it("allows the assigned finance reviewer to reject an under-review deposit", async () => {
    const { customerId, financeId, now } = await seedUsers(true);
    const deposit = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 47000, idempotencyKey: randomUUID(), requestedAt: now + 1
    });
    await env.SERVICE_TEST_DB.prepare(`
      UPDATE deposit_requests
         SET status = 'under_review', reviewed_by = ?, reviewed_at = ?, updated_at = ?
       WHERE id = ? AND status = 'submitted'
    `).bind(financeId, now + 2, now + 2, deposit.depositRequestId).run();

    const result = await reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      depositRequestId: deposit.depositRequestId,
      actorUserId: financeId,
      decision: "reject",
      reason: "Receipt does not match the transfer",
      idempotencyKey: randomUUID(),
      requestedAt: now + 3
    });
    expect(result.status).toBe("rejected");

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT status, reviewed_by AS reviewedBy
        FROM deposit_requests WHERE id = ?
    `).bind(deposit.depositRequestId).first<{ status: string; reviewedBy: string }>();
    expect(row).toEqual({ status: "rejected", reviewedBy: financeId });
  });

  it("rejects a deposit without creating a ledger credit", async () => {
    const { customerId, financeId, now } = await seedUsers(true);
    const deposit = await submitManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      userId: customerId, amountIrr: 42000, idempotencyKey: randomUUID(), requestedAt: now + 1
    });
    const result = await reviewManualDeposit({ DB: env.SERVICE_TEST_DB }, {
      depositRequestId: deposit.depositRequestId,
      actorUserId: financeId,
      decision: "reject",
      reason: "Receipt does not match the transfer",
      idempotencyKey: randomUUID(),
      requestedAt: now + 2
    });
    expect(result.status).toBe("rejected");

    const row = await env.SERVICE_TEST_DB.prepare(`
      SELECT d.status, d.ledger_transaction_id AS transactionId,
             w.cached_balance_irr AS balance
        FROM deposit_requests d JOIN wallets w ON w.id = d.wallet_id
       WHERE d.id = ?
    `).bind(deposit.depositRequestId).first<{
      status: string; transactionId: string | null; balance: number;
    }>();
    expect(row).toEqual({ status: "rejected", transactionId: null, balance: 0 });
  });
});
