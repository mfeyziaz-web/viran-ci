import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { submitManualDeposit } from "../src/services/wallet-deposits";
import {
  getCustomerWalletSummary,
  getFinanceDepositReceipt,
  listCustomerDepositRequests,
  listFinanceDepositQueue
} from "../src/services/telegram-wallet-queries";

const db = env.SERVICE_TEST_DB;

async function seedCustomerAndFinance() {
  const suffix = randomUUID();
  const now = Date.now();
  const customerId = "query-customer-" + suffix;
  const financeId = "query-finance-" + suffix;
  await db.batch([
    db.prepare("INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES (?, 'Query Customer', 'active', ?, ?)").bind(customerId, now, now),
    db.prepare("INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES (?, 'Query Finance', 'active', ?, ?)").bind(financeId, now, now),
    db.prepare("INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at) VALUES (?, ?, 'role-customer-v1', ?, ?)").bind("query-role-customer-" + suffix, customerId, customerId, now),
    db.prepare("INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at) VALUES (?, ?, 'role-finance-v1', ?, ?)").bind("query-role-finance-" + suffix, financeId, financeId, now)
  ]);
  return { customerId, financeId, now };
}

describe("Telegram wallet query services", () => {
  it("returns only the requested customer's wallet balance and deposit history", async () => {
    const { customerId, now } = await seedCustomerAndFinance();
    const deposit = await submitManualDeposit({ DB: db }, {
      userId: customerId,
      amountIrr: 125000,
      idempotencyKey: randomUUID(),
      requestedAt: now + 1,
      receiptFileId: "photo:telegram-file"
    });

    const wallet = await getCustomerWalletSummary(db, customerId);
    const history = await listCustomerDepositRequests(db, customerId, 5);

    expect(wallet.balanceIrr).toBe(0);
    expect(wallet.currencyCode).toBe("IRR");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: deposit.depositRequestId,
      amountIrr: 125000,
      status: "submitted",
      receiptAttached: true
    });
    expect(await listCustomerDepositRequests(db, "another-user", 5)).toEqual([]);
  });

  it("allows Finance to view the global pending queue", async () => {
    const { customerId, financeId, now } = await seedCustomerAndFinance();
    const deposit = await submitManualDeposit({ DB: db }, {
      userId: customerId,
      amountIrr: 78000,
      idempotencyKey: randomUUID(),
      requestedAt: now + 1,
      customerNote: "Bank transfer"
    });

    const queue = await listFinanceDepositQueue(db, financeId, now + 2, 10);
    expect(queue.some(item => item.id === deposit.depositRequestId)).toBe(true);
    expect(queue.find(item => item.id === deposit.depositRequestId)).toMatchObject({
      customerUserId: customerId,
      customerName: "Query Customer",
      customerNote: "Bank transfer",
      receiptAttached: false
    });
  });

  it("requires a currently active Finance grant to retrieve a receipt", async () => {
    const { customerId, financeId, now } = await seedCustomerAndFinance();
    const deposit = await submitManualDeposit({ DB: db }, {
      userId: customerId,
      amountIrr: 99000,
      idempotencyKey: randomUUID(),
      requestedAt: now + 1,
      receiptFileId: "photo:finance-receipt-test"
    });

    const receipt = await getFinanceDepositReceipt(
      db, financeId, deposit.depositRequestId, now + 2
    );
    expect(receipt.receiptFileRef).toBe("photo:finance-receipt-test");

    await db.prepare(`
      UPDATE user_roles SET revoked_at = ?, revoked_by = ?
       WHERE user_id = ? AND role_id = 'role-finance-v1'
    `).bind(now + 3, financeId, financeId).run();

    await expect(getFinanceDepositReceipt(
      db, financeId, deposit.depositRequestId, now + 4
    )).rejects.toThrow("deposit_queue_permission_denied");
  });

  it("does not allow customers to read the global Finance queue", async () => {
    const { customerId, now } = await seedCustomerAndFinance();
    await expect(listFinanceDepositQueue(db, customerId, now + 1, 10))
      .rejects.toThrow("deposit_queue_permission_denied");
  });

  it("validates limits and timestamps", async () => {
    const { financeId, now } = await seedCustomerAndFinance();
    await expect(listCustomerDepositRequests(db, "any-user", 0))
      .rejects.toThrow("invalid_finance_query_limit");
    await expect(listFinanceDepositQueue(db, financeId, 0, 10))
      .rejects.toThrow("invalid_finance_query_timestamp");
  });
});
