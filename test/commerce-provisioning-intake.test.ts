import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ensureCustomerWallet } from "../src/services/wallet-deposits";
import { checkoutWithWallet } from "../src/services/wallet-checkout";
import { intakeNextCommerceProvisioningEvent } from "../src/services/commerce-provisioning-intake";
import {
  claimNextCommerceProvisioningJob,
  completeCommerceProvisioningJob,
  retryCommerceProvisioningJob
} from "../src/services/commerce-provisioning-job-runner";

async function createPaidOrder(prefix: string) {
  const db = env.SERVICE_TEST_DB;
  const now = Date.now();
  const userId = prefix + "-user";
  await db.batch([
    db.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)")
      .bind(userId, now, now),
    db.prepare("INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at) VALUES (?, ?, 'role-customer-v1', ?, ?)")
      .bind(prefix + "-role", userId, userId, now)
  ]);

  const wallet = await ensureCustomerWallet({ DB: db }, { userId, requestedAt: now + 1 });
  const cashId = prefix + "-cash";
  const openingId = prefix + "-opening";
  const walletAccount = await db.prepare(
    "SELECT ledger_account_id FROM wallets WHERE id = ?"
  ).bind(wallet.walletId).first<{ ledger_account_id: string }>();
  if (!walletAccount) throw new Error("test_wallet_account_missing");

  await db.batch([
    db.prepare("INSERT INTO ledger_accounts (id, code, account_type, currency_code, system_code, created_at) VALUES (?, ?, 'asset', 'IRR', ?, ?)")
      .bind(cashId, prefix + "-cash-code", prefix + "-cash-system", now + 2),
    db.prepare(`INSERT INTO ledger_transactions (
      id, transaction_type, status, currency_code, reference_type, reference_id,
      idempotency_key, request_hash, actor_type, created_at
    ) VALUES (?, 'opening_balance', 'draft', 'IRR', 'test_seed', ?, ?, ?, 'system', ?)`)
      .bind(openingId, userId, openingId, prefix + "-opening-key", now + 2),
    db.prepare("INSERT INTO ledger_entries (id, transaction_id, account_id, side, amount_irr, created_at) VALUES (?, ?, ?, 'debit', 50000, ?)")
      .bind(prefix + "-cash-entry", openingId, cashId, now + 2),
    db.prepare("INSERT INTO ledger_entries (id, transaction_id, account_id, side, amount_irr, created_at) VALUES (?, ?, ?, 'credit', 50000, ?)")
      .bind(prefix + "-wallet-entry", openingId, walletAccount.ledger_account_id, now + 2),
    db.prepare("UPDATE ledger_transactions SET status = 'posted', posted_at = ? WHERE id = ? AND status = 'draft'")
      .bind(now + 2, openingId)
  ]);

  const productId = prefix + "-product";
  const versionId = prefix + "-version";
  await db.batch([
    db.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Intake test product', 'active', ?, ?)")
      .bind(productId, prefix + "-code", now, now),
    db.prepare(`INSERT INTO product_versions (
      id, product_id, version_number, quota_bytes, duration_seconds, price_irr,
      currency_code, display_quota_value, display_quota_unit, status, valid_from, created_at
    ) VALUES (?, ?, 1, 1073741824, 2592000, 12000, 'IRR', 1, 'GB', 'active', ?, ?)`)
      .bind(versionId, productId, now - 1000, now)
  ]);

  const checkout = await checkoutWithWallet({ DB: db }, {
    userId, productId, idempotencyKey: prefix + "-checkout-key", requestedAt: now + 10
  });
  return { db, orderId: checkout.orderId, eventId: checkout.provisioningEventId, userId };
}

describe("commerce provisioning intake", () => {
  it("atomically creates a pending subscription and durable job before acknowledging the paid-order event", async () => {
    const { db, orderId, eventId, userId } = await createPaidOrder("commerce-intake-" + randomUUID());
    const result = await intakeNextCommerceProvisioningEvent(db, { now: Date.now() + 100, eventId });

    expect(result).toMatchObject({
      status: "accepted",
      eventId,
      orderId,
      subscriptionIds: expect.arrayContaining([expect.any(String)]),
      jobIds: expect.arrayContaining([expect.any(String)])
    });

    const order = await db.prepare("SELECT status, provisioning_deadline_at AS deadline FROM orders WHERE id = ?")
      .bind(orderId).first<{ status: string; deadline: number | null }>();
    expect(order?.status).toBe("provisioning");
    expect(order?.deadline).toBeGreaterThan(Date.now());

    const subscription = await db.prepare(`
      SELECT s.status, s.starts_at AS startsAt, s.expires_at AS expiresAt,
             s.customer_user_id AS customerUserId, s.quota_bytes AS quotaBytes
        FROM subscriptions s JOIN order_items i ON i.id = s.order_item_id
       WHERE i.order_id = ?
    `).bind(orderId).first<{
      status: string; startsAt: number | null; expiresAt: number | null;
      customerUserId: string; quotaBytes: number;
    }>();
    expect(subscription).toMatchObject({
      status: "pending_provision", startsAt: null, expiresAt: null,
      customerUserId: userId, quotaBytes: 1073741824
    });

    const job = await db.prepare(`
      SELECT j.status, j.order_id AS orderId, j.subscription_id AS subscriptionId,
             j.outbox_event_id AS eventId
        FROM commerce_provisioning_jobs j WHERE j.order_id = ?
    `).bind(orderId).first<{
      status: string; orderId: string; subscriptionId: string; eventId: string;
    }>();
    expect(job?.status).toBe("queued");
    expect(job?.orderId).toBe(orderId);
    expect(job?.eventId).toBe(eventId);

    const outbox = await db.prepare("SELECT status, delivered_at AS deliveredAt FROM outbox_events WHERE id = ?")
      .bind(eventId).first<{ status: string; deliveredAt: number | null }>();
    expect(outbox?.status).toBe("delivered");
    expect(outbox?.deliveredAt).not.toBeNull();

    await expect(intakeNextCommerceProvisioningEvent(db, { now: Date.now() + 200, eventId }))
      .resolves.toEqual({ status: "idle" });
  });

  it("allows only one concurrent intake to own the event", async () => {
    const { db, orderId, eventId } = await createPaidOrder("commerce-race-" + randomUUID());
    const results = await Promise.all([
      intakeNextCommerceProvisioningEvent(db, { now: Date.now() + 100, eventId }),
      intakeNextCommerceProvisioningEvent(db, { now: Date.now() + 100, eventId })
    ]);
    expect(results.filter(result => result.status === "accepted")).toHaveLength(1);
    expect(results.some(result => result.status === "idle")).toBe(true);

    const jobs = await db.prepare("SELECT COUNT(*) AS count FROM commerce_provisioning_jobs WHERE order_id = ?")
      .bind(orderId).first<{ count: number }>();
    const subscriptions = await db.prepare(`
      SELECT COUNT(*) AS count FROM subscriptions s
      JOIN order_items i ON i.id = s.order_item_id WHERE i.order_id = ?
    `).bind(orderId).first<{ count: number }>();
    const outbox = await db.prepare("SELECT status FROM outbox_events WHERE id = ?")
      .bind(eventId).first<{ status: string }>();
    expect(jobs?.count).toBe(1);
    expect(subscriptions?.count).toBe(1);
    expect(outbox?.status).toBe("delivered");
  });
});


describe("commerce provisioning job runner", () => {
  async function queueOneJob(prefix: string) {
    const { db, orderId, eventId } = await createPaidOrder(prefix + randomUUID());
    const intakeNow = Date.now() + 200;
    const intake = await intakeNextCommerceProvisioningEvent(db, { now: intakeNow, eventId });
    expect(intake.status).toBe("accepted");
    if (intake.status !== "accepted") throw new Error("test_intake_not_accepted");
    return { db, orderId, jobId: intake.jobIds[0], eventId, intakeNow };
  }

  it("claims a queued job once and fences stale owners after lease reclamation", async () => {
    const { db, jobId, intakeNow } = await queueOneJob("commerce-job-lease-");
    const first = await claimNextCommerceProvisioningJob(db, {
      now: intakeNow + 1, leaseMs: 100, jobId
    });
    expect(first.status).toBe("claimed");
    if (first.status !== "claimed") throw new Error("test_job_not_claimed");
    expect(first.job.id).toBe(jobId);
    expect(first.job.subscriptionStatus).toBe("pending_provision");
    expect(first.job.orderStatus).toBe("provisioning");

    await expect(claimNextCommerceProvisioningJob(db, {
      now: intakeNow + 2, leaseMs: 100, jobId
    })).resolves.toEqual({ status: "idle" });

    const reclaimed = await claimNextCommerceProvisioningJob(db, {
      now: first.job.lockedUntil, leaseMs: 100, jobId
    });
    expect(reclaimed.status).toBe("claimed");
    if (reclaimed.status !== "claimed") throw new Error("test_job_not_reclaimed");
    expect(reclaimed.job.lockToken).not.toBe(first.job.lockToken);

    await expect(retryCommerceProvisioningJob(db, {
      jobId, lockToken: first.job.lockToken, now: first.job.lockedUntil + 1,
      errorCode: "stale_worker"
    })).resolves.toEqual({ status: "lease_lost", jobId });
  });

  it("schedules exponential retry and makes the job claimable at its due time", async () => {
    const { db, jobId, intakeNow } = await queueOneJob("commerce-job-retry-");
    const claimed = await claimNextCommerceProvisioningJob(db, { now: intakeNow + 1, jobId });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("test_job_not_claimed");

    const failedAt = intakeNow + 2;
    const retry = await retryCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: failedAt,
      errorCode: "worker_capacity_unavailable",
      baseRetryMs: 1_000, maxRetryMs: 10_000
    });
    expect(retry).toEqual({
      status: "retry_scheduled", jobId,
      availableAt: failedAt + 1_000, attemptCount: 1
    });

    await expect(claimNextCommerceProvisioningJob(db, {
      now: failedAt + 999, jobId
    })).resolves.toEqual({ status: "idle" });

    const next = await claimNextCommerceProvisioningJob(db, {
      now: failedAt + 1_000, jobId
    });
    expect(next.status).toBe("claimed");
    if (next.status === "claimed") {
      expect(next.job.attemptCount).toBe(2);
    }
  });

  it("does not complete before activation and dead-letters at the attempt limit", async () => {
    const { db, jobId, intakeNow } = await queueOneJob("commerce-job-terminal-");
    const claimed = await claimNextCommerceProvisioningJob(db, { now: intakeNow + 1, jobId });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("test_job_not_claimed");

    await expect(completeCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: intakeNow + 2
    })).resolves.toEqual({ status: "not_ready", jobId });

    await expect(retryCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: intakeNow + 3,
      errorCode: "provisioning_failed", maxAttempts: 1
    })).resolves.toEqual({
      status: "dead_lettered", jobId, attemptCount: 1
    });
  });
});
