import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  dispatchQuotaOutboxScheduler,
  type QuotaOutboxSchedulerEnv
} from "../src/services/quota-outbox-scheduler";
import { dispatchQuotaLedgerOutbox } from "../src/services/quota-ledger-outbox-dispatcher";
import {
  provisionQuotaLedger,
  type QuotaLedgerProvisioningEnv
} from "../src/services/quota-ledger-provisioning";

const DB = env.PRODUCTION_MIGRATION_DB;
const SCHEDULER_ENV: QuotaOutboxSchedulerEnv = {
  DB,
  QUOTA_LEDGER: env.QUOTA_LEDGER
};
const PROVISION_ENV: QuotaLedgerProvisioningEnv = {
  DB,
  QUOTA_LEDGER: env.QUOTA_LEDGER
};
const NOW = Date.now() - 10_000;

async function seedActiveSubscription(prefix: string): Promise<string> {
  const id = {
    user: prefix + "-user",
    product: prefix + "-product",
    version: prefix + "-version",
    order: prefix + "-order",
    item: prefix + "-item",
    subscription: prefix + "-subscription"
  };
  await DB.batch([
    DB.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)").bind(id.user, NOW, NOW),
    DB.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Scheduler test', 'active', ?, ?)").bind(id.product, prefix + "-code", NOW, NOW),
    DB.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 4096, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(id.version, id.product, NOW),
    DB.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(id.order, prefix + "-order-number", id.user, prefix + "-order-key", NOW),
    DB.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Scheduler test', 4096, 86400, 1000, 'IRR', 1, 1000, ?)").bind(id.item, id.order, id.user, id.product, id.version, NOW),
    DB.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 4096, 0, 0, ?, ?, ?, ?, ?)").bind(id.subscription, id.user, id.item, NOW, NOW + 86_400_000, NOW, NOW, NOW)
  ]);
  return id.subscription;
}

async function provision(subscriptionId: string): Promise<void> {
  const result = await provisionQuotaLedger(PROVISION_ENV, {
    subscriptionId,
    nowMs: NOW + 1
  });
  expect(result.status).toBe("provisioned");
}

describe("quota Outbox scheduled orchestration", () => {
  it("processes a bounded keyset page, resumes after restart, then wraps the cursor", async () => {
    const prefix = "scheduler-page-" + crypto.randomUUID();
    const ids = [
      await seedActiveSubscription(prefix + "-a"),
      await seedActiveSubscription(prefix + "-b"),
      await seedActiveSubscription(prefix + "-c")
    ];
    for (const id of ids) await provision(id);

    const first = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: NOW + 2,
      maxLedgers: 2,
      batchSize: 10
    });
    expect(first).toMatchObject({
      status: "processed",
      examinedLedgers: 2,
      cursorReset: false
    });
    const firstLedgerKeys = first.results.map(result => {
      if (result.status === "rejected") throw new Error("scheduler rejected a valid ledger");
      return result.ledgerKey;
    });
    expect(firstLedgerKeys).toEqual(
      ids.slice(0, 2).map(id => "subscription:" + id).sort()
    );

    const cursorAfterFirst = await DB.prepare(
      "SELECT cursor_subscription_id FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ cursor_subscription_id: string | null }>();
    expect(cursorAfterFirst?.cursor_subscription_id).toBe(ids.slice(0, 2).map(id => id).sort().at(-1));

    const second = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: Date.now() + 10,
      maxLedgers: 2,
      batchSize: 10
    });
    expect(second).toMatchObject({
      status: "processed",
      examinedLedgers: 1,
      cursorReset: true
    });
    const lastResult = second.results[0];
    expect(lastResult?.status).toBe("processed");
    if (!lastResult || lastResult.status === "rejected") {
      throw new Error("scheduler rejected the final valid ledger");
    }
    expect(lastResult.ledgerKey).toBe("subscription:" + ids[2]);

    const cursorAfterWrap = await DB.prepare(
      "SELECT cursor_subscription_id FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ cursor_subscription_id: string | null }>();
    expect(cursorAfterWrap?.cursor_subscription_id).toBeNull();

    const pending = await DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_dispositions WHERE ledger_id IN (?, ?, ?) AND disposition = 'received'"
    ).bind(...ids.map(id => "subscription:" + id)).first<{ count: number }>();
    expect(pending?.count).toBe(0);
  });


  it("renews the global scheduler lease during a ledger dispatch", async () => {
    const prefix = "scheduler-heartbeat-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    await provision(subscriptionId);
    let renewals = 0;
    const heartbeatDb = new Proxy(DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            if (query.includes("SET lease_until = MAX(lease_until, ?)")) renewals++;
            return target.prepare(query);
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      }
    }) as unknown as D1Database;
    const result = await dispatchQuotaOutboxScheduler({
      DB: heartbeatDb,
      QUOTA_LEDGER: SCHEDULER_ENV.QUOTA_LEDGER
    }, {
      nowMs: Date.now() + 10_000,
      maxLedgers: 1,
      batchSize: 10,
      leaseTtlMs: 5_000
    });
    expect(result.status).toBe("processed");
    expect(result.results[0]).toMatchObject({ status: "processed", acknowledged: 1 });
    // One acquisition-cycle renewal plus heartbeats before event processing and ACK.
    expect(renewals).toBeGreaterThanOrEqual(3);
  });

  it("does not allow a second scheduler invocation to steal a live global lease", async () => {
    const previous = await DB.prepare("SELECT updated_at FROM quota_outbox_scheduler_state WHERE singleton_id = 1").first<{ updated_at: number }>();
    const now = Math.max(Date.now() + 1_000, (previous?.updated_at ?? 0) + 1_000);
    await DB.prepare(`
      INSERT INTO quota_outbox_scheduler_state (
        singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
      ) VALUES (1, NULL, ?, ?, ?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        cursor_subscription_id = NULL,
        lease_token = excluded.lease_token,
        lease_until = excluded.lease_until,
        updated_at = excluded.updated_at
    `).bind("scheduler-owner-token", now + 60_000, now).run();

    const result = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: now + 1,
      maxLedgers: 2
    });
    expect(result).toMatchObject({
      status: "busy",
      examinedLedgers: 0,
      code: "scheduler_lease_held"
    });
    await DB.prepare(`UPDATE quota_outbox_scheduler_state
      SET lease_token = NULL, lease_until = 0, updated_at = ?
      WHERE singleton_id = 1 AND lease_token = ?`).bind(now + 2, "scheduler-owner-token").run();
  });

  it("wraps an exhausted durable cursor without processing an extra ledger", async () => {
    const previous = await DB.prepare(
      "SELECT updated_at FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ updated_at: number }>();
    const maximum = await DB.prepare(
      "SELECT MAX(subscription_id) AS subscription_id FROM quota_ledger_registry WHERE lifecycle_state IN ('active', 'revoked')"
    ).first<{ subscription_id: string | null }>();
    const now = Math.max(Date.now() + 1_000, (previous?.updated_at ?? 0) + 1_000);
    if (maximum?.subscription_id) {
      await DB.prepare(`
        INSERT INTO quota_outbox_scheduler_state (
          singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
        ) VALUES (1, ?, NULL, 0, ?)
        ON CONFLICT(singleton_id) DO UPDATE SET
          cursor_subscription_id = excluded.cursor_subscription_id,
          lease_token = NULL, lease_until = 0,
          updated_at = MAX(quota_outbox_scheduler_state.updated_at, excluded.updated_at)
      `).bind(maximum.subscription_id, now).run();
    }

    const result = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: now + 1,
      maxLedgers: 2
    });
    expect(result).toMatchObject({
      status: "idle",
      examinedLedgers: 0,
      cursorReset: maximum?.subscription_id !== null
    });
    const state = await DB.prepare(
      "SELECT cursor_subscription_id FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ cursor_subscription_id: string | null }>();
    expect(state?.cursor_subscription_id).toBeNull();
  });

  it("recovers an expired global scheduler lease and continues from its durable cursor", async () => {
    const prefix = "!scheduler-expired-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    await provision(subscriptionId);
    const previous = await DB.prepare(
      "SELECT updated_at FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ updated_at: number }>();
    const now = Math.max(Date.now() + 5_000, (previous?.updated_at ?? 0) + 5_000);
    await DB.prepare(`
      INSERT INTO quota_outbox_scheduler_state (
        singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
      ) VALUES (1, NULL, ?, ?, ?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        cursor_subscription_id = NULL,
        lease_token = excluded.lease_token,
        lease_until = excluded.lease_until,
        updated_at = excluded.updated_at
    `).bind("expired-scheduler-owner-" + crypto.randomUUID(), now - 1, now).run();

    const result = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: now + 1,
      maxLedgers: 1,
      batchSize: 10
    });
    expect(result).toMatchObject({
      status: "processed",
      examinedLedgers: 1,
      cursorReset: false
    });
    const disposition = await DB.prepare(
      "SELECT disposition FROM quota_event_dispositions WHERE ledger_id = ? AND event_id = 1"
    ).bind("subscription:" + subscriptionId).first<{ disposition: string }>();
    expect(disposition?.disposition).toBe("audit_only");
    const state = await DB.prepare(
      "SELECT lease_token, lease_until FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ lease_token: string | null; lease_until: number }>();
    expect(state).toEqual({ lease_token: null, lease_until: 0 });
  });

  it("safely replays a ledger when dispatch completed before the scheduler cursor was advanced", async () => {
    const prefix = "!scheduler-replay-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    await provision(subscriptionId);
    const ledgerKey = "subscription:" + subscriptionId;
    const firstAttempt = await dispatchQuotaLedgerOutbox(SCHEDULER_ENV, {      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });
    expect(firstAttempt).toMatchObject({
      status: "processed",
      acknowledged: 1
    });

    const replay = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: Date.now() + 2_000,
      maxLedgers: 1,
      batchSize: 10
    });
    expect(replay.status).toBe("processed");
    const dispositionCount = await DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_dispositions WHERE ledger_id = ? AND event_id = 1"
    ).bind(ledgerKey).first<{ count: number }>();
    expect(dispositionCount?.count).toBe(1);
    const pending = await env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName(ledgerKey)
    ).getPendingOutboxRaw(10);
    expect(pending).toHaveLength(0);
  });

  it("serializes truly concurrent scheduler invocations while the first holds the global lease", async () => {
    const previous = await DB.prepare(
      "SELECT updated_at FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ updated_at: number }>();
    const now = Math.max(Date.now() + 10_000, (previous?.updated_at ?? 0) + 10_000);
    await DB.prepare(`
      INSERT INTO quota_outbox_scheduler_state (
        singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
      ) VALUES (1, NULL, NULL, 0, ?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        cursor_subscription_id = NULL,
        lease_token = NULL,
        lease_until = 0,
        updated_at = MAX(quota_outbox_scheduler_state.updated_at, excluded.updated_at)
    `).bind(now).run();

    const namespace = SCHEDULER_ENV.QUOTA_LEDGER;
    let releaseOutboxRead!: () => void;
    const outboxReadGate = new Promise<void>(resolve => {
      releaseOutboxRead = resolve;
    });
    let signalOutboxRead!: () => void;
    const outboxReadStarted = new Promise<void>(resolve => {
      signalOutboxRead = resolve;
    });
    let signaled = false;

    const gatedNamespace = {
      idFromName: (name: string) => namespace.idFromName(name),
      get: (id: Parameters<typeof namespace.get>[0]) => {
        const stub = namespace.get(id);
        return new Proxy(stub, {
          get(target, property) {
            const member = Reflect.get(target, property, target) as unknown;
            if (property === "getPendingOutboxRaw" && typeof member === "function") {
              return async (...args: unknown[]) => {
                if (!signaled) {
                  signaled = true;
                  signalOutboxRead();
                }
                await outboxReadGate;
                return member.apply(target, args);
              };
            }
            return typeof member === "function" ? member.bind(target) : member;
          }
        });
      }
    } as unknown as typeof namespace;
    const gatedEnv: QuotaOutboxSchedulerEnv = {
      DB,
      QUOTA_LEDGER: gatedNamespace
    };

    const firstInvocation = dispatchQuotaOutboxScheduler(gatedEnv, {
      nowMs: now,
      maxLedgers: 1,
      batchSize: 10
    });

    let secondInvocation: Awaited<ReturnType<typeof dispatchQuotaOutboxScheduler>>;
    try {
      await outboxReadStarted;
      secondInvocation = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
        nowMs: now + 1,
        maxLedgers: 1,
        batchSize: 10
      });
    } finally {
      releaseOutboxRead();
    }

    const firstResult = await firstInvocation;
    expect(secondInvocation!).toMatchObject({
      status: "busy",
      examinedLedgers: 0,
      code: "scheduler_lease_held"
    });
    expect(firstResult.status).toBe("processed");
    expect(firstResult.examinedLedgers).toBe(1);
  });


  it("fences an expired scheduler owner from advancing the cursor after takeover", async () => {
    const anchorPrefix = "!scheduler-zfence-a-" + crypto.randomUUID();
    const anchorSubscriptionId = await seedActiveSubscription(anchorPrefix);
    await provision(anchorSubscriptionId);
    const prefix = "!scheduler-zfence-z-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    await provision(subscriptionId);
    const ledgerKey = "subscription:" + subscriptionId;
    const previous = await DB.prepare(
      "SELECT updated_at FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ updated_at: number }>();
    const now = Math.max(Date.now() + 10_000, (previous?.updated_at ?? 0) + 10_000);
    await DB.prepare(`
      INSERT INTO quota_outbox_scheduler_state (
        singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
      ) VALUES (1, ?, NULL, 0, ?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        cursor_subscription_id = excluded.cursor_subscription_id,
        lease_token = NULL, lease_until = 0,
        updated_at = MAX(quota_outbox_scheduler_state.updated_at, excluded.updated_at)
    `).bind(anchorSubscriptionId, now).run();

    let releaseAdvance!: () => void;
    const advanceGate = new Promise<void>(resolve => { releaseAdvance = resolve; });
    let signalAdvance!: () => void;
    const advanceStarted = new Promise<void>(resolve => { signalAdvance = resolve; });
    let signaled = false;
    const gatedDb = new Proxy(DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            const statement = target.prepare(query);
            if (!query.includes("SET cursor_subscription_id = ?") ||
                !query.includes("WHERE singleton_id = 1 AND lease_token = ?")) {
              return statement;
            }
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return {
                  run: async () => {
                    if (!signaled) {
                      signaled = true;
                      signalAdvance();
                    }
                    await advanceGate;
                    return bound.run();
                  }
                };
              }
            };
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      }
    }) as unknown as D1Database;

    const firstInvocation = dispatchQuotaOutboxScheduler({
      DB: gatedDb,
      QUOTA_LEDGER: SCHEDULER_ENV.QUOTA_LEDGER
    }, { nowMs: now, maxLedgers: 1, batchSize: 10, leaseTtlMs: 5_000 });

    const newOwnerToken = "scheduler-takeover-" + crypto.randomUUID();
    try {
      await advanceStarted;
      const pendingBeforeTakeover = await env.QUOTA_LEDGER.get(
        env.QUOTA_LEDGER.idFromName(ledgerKey)
      ).getPendingOutboxRaw(10);
      expect(pendingBeforeTakeover).toHaveLength(0);

      const expired = await DB.prepare(`
        UPDATE quota_outbox_scheduler_state
           SET lease_token = NULL, lease_until = 0,
               updated_at = MAX(updated_at, ?)
         WHERE singleton_id = 1 AND lease_token IS NOT NULL
      `).bind(now + 1).run();
      expect(expired.meta.changes).toBe(1);
      const takeover = await DB.prepare(`
        UPDATE quota_outbox_scheduler_state
           SET lease_token = ?, lease_until = ?, updated_at = MAX(updated_at, ?)
         WHERE singleton_id = 1 AND lease_token IS NULL
      `).bind(newOwnerToken, now + 5_000, now + 2).run();
      expect(takeover.meta.changes).toBe(1);
    } finally {
      releaseAdvance();
    }

    const firstResult = await firstInvocation;
    expect(firstResult).toMatchObject({
      status: "processed", examinedLedgers: 1, code: "scheduler_lease_lost"
    });
    expect(firstResult.results[0]).toMatchObject({
      status: "processed", acknowledged: 1
    });
    const state = await DB.prepare(`
      SELECT cursor_subscription_id, lease_token, lease_until
        FROM quota_outbox_scheduler_state WHERE singleton_id = 1
    `).first<{
      cursor_subscription_id: string | null;
      lease_token: string | null;
      lease_until: number;
    }>();
    expect(state).toEqual({
      cursor_subscription_id: anchorSubscriptionId,
      lease_token: newOwnerToken,
      lease_until: now + 5_000
    });
    await DB.prepare(`
      UPDATE quota_outbox_scheduler_state
         SET lease_token = NULL, lease_until = 0,
             updated_at = MAX(updated_at, ?)
       WHERE singleton_id = 1 AND lease_token = ?
    `).bind(now + 3, newOwnerToken).run();
  });

  it("recovers after dispatch is acknowledged but the scheduler stops before cursor advancement", async () => {
    const anchorPrefix = "zzzz-scheduler-crash-anchor-" + crypto.randomUUID();
    const anchorSubscriptionId = await seedActiveSubscription(anchorPrefix);
    await provision(anchorSubscriptionId);
    const targetPrefix = "zzzz-scheduler-crash-target-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(targetPrefix);
    await provision(subscriptionId);
    const ledgerKey = "subscription:" + subscriptionId;

    await DB.prepare(`
      INSERT INTO quota_outbox_scheduler_state (
        singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at
      ) VALUES (1, ?, NULL, 0, ?)
      ON CONFLICT(singleton_id) DO UPDATE SET
        cursor_subscription_id = excluded.cursor_subscription_id,
        lease_token = NULL, lease_until = 0,
        updated_at = MAX(quota_outbox_scheduler_state.updated_at, excluded.updated_at)
    `).bind(anchorSubscriptionId, Date.now() + 20_000).run();

    let releaseCursorWrite!: () => void;
    const cursorWriteGate = new Promise<void>(resolve => { releaseCursorWrite = resolve; });
    let signalCursorWrite!: () => void;
    const cursorWriteStarted = new Promise<void>(resolve => { signalCursorWrite = resolve; });
    let signaled = false;
    const gatedDb = new Proxy(DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            const statement = target.prepare(query);
            if (!query.includes("SET cursor_subscription_id = ?") ||
                !query.includes("WHERE singleton_id = 1 AND lease_token = ?")) {
              return statement;
            }
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return {
                  run: async () => {
                    if (!signaled) {
                      signaled = true;
                      signalCursorWrite();
                    }
                    await cursorWriteGate;
                    return bound.run();
                  }
                };
              }
            };
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      }
    }) as unknown as D1Database;

    const firstInvocation = dispatchQuotaOutboxScheduler({
      DB: gatedDb,
      QUOTA_LEDGER: SCHEDULER_ENV.QUOTA_LEDGER
    }, {
      nowMs: Date.now() + 21_000,
      maxLedgers: 1,
      batchSize: 10,
      leaseTtlMs: 5_000
    });

    let recoveryResult: Awaited<ReturnType<typeof dispatchQuotaOutboxScheduler>>;
    try {
      await cursorWriteStarted;
      const pendingAfterFirstDispatch = await env.QUOTA_LEDGER.get(
        env.QUOTA_LEDGER.idFromName(ledgerKey)
      ).getPendingOutboxRaw(10);
      expect(pendingAfterFirstDispatch).toHaveLength(0);

      const current = await DB.prepare(`
        SELECT lease_token, lease_until
          FROM quota_outbox_scheduler_state WHERE singleton_id = 1
      `).first<{ lease_token: string | null; lease_until: number }>();
      expect(current?.lease_token).not.toBeNull();

      // Simulate process death: the old invocation never completes its cursor write.
      await DB.prepare(`
        UPDATE quota_outbox_scheduler_state
           SET lease_token = NULL, lease_until = 0,
               updated_at = MAX(updated_at, ?)
         WHERE singleton_id = 1 AND lease_token = ?
      `).bind(Date.now() + 22_000, current!.lease_token).run();

      recoveryResult = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
        nowMs: Date.now() + 23_000,
        maxLedgers: 1,
        batchSize: 10,
        leaseTtlMs: 5_000
      });
    } finally {
      releaseCursorWrite();
    }

    const interruptedResult = await firstInvocation;
    expect(interruptedResult).toMatchObject({
      status: "processed",
      examinedLedgers: 1,
      code: "scheduler_lease_lost"
    });
    expect(interruptedResult.results[0]).toMatchObject({
      status: "processed",
      acknowledged: 1
    });
    expect(recoveryResult!).toMatchObject({
      status: "processed",
      examinedLedgers: 1
    });
    const disposition = await DB.prepare(`
      SELECT COUNT(*) AS count
        FROM quota_event_dispositions
       WHERE ledger_id = ? AND event_id = 1
         AND disposition = 'audit_only'
    `).bind(ledgerKey).first<{ count: number }>();
    expect(disposition?.count).toBe(1);
    const pendingAfterRecovery = await env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName(ledgerKey)
    ).getPendingOutboxRaw(10);
    expect(pendingAfterRecovery).toHaveLength(0);
    const state = await DB.prepare(`
      SELECT cursor_subscription_id, lease_token, lease_until
        FROM quota_outbox_scheduler_state WHERE singleton_id = 1
    `).first<{
      cursor_subscription_id: string | null;
      lease_token: string | null;
      lease_until: number;
    }>();
    expect(state).toEqual({
      cursor_subscription_id: subscriptionId,
      lease_token: null,
      lease_until: 0
    });
  });


  it("projects grant issuance and final settlement through the scheduled ledger scan", async () => {
    const prefix = "zzzzzz-scheduled-settlement-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const accountId = prefix + "-account";
    const workerId = prefix + "-worker";
    const assignmentId = prefix + "-assignment";
    await DB.batch([
      DB.prepare("INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, created_at, updated_at) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)").bind(accountId, prefix + "-label", prefix + "-cf-account", NOW, NOW),
      DB.prepare("INSERT INTO workers (id, account_id, worker_name, status, protocol_capabilities_json, created_at, updated_at) VALUES (?, ?, ?, 'active', '{}', ?, ?)").bind(workerId, accountId, prefix + "-worker-name", NOW, NOW),
      DB.prepare("INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)").bind(assignmentId, subscriptionId, workerId, accountId, prefix + "-assignment-key", NOW, NOW)
    ]);
    await provision(subscriptionId);

    const ledgerKey = "subscription:" + subscriptionId;
    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    await expect(stub.openSession({
      sessionId: prefix + "-session",
      assignmentId,
      workerId,
      sourceInstanceId: prefix + "-instance",
      measurementEpoch: prefix + "-epoch",
      nowMs: NOW + 2
    })).resolves.toMatchObject({ ok: true });
    await expect(stub.issueGrant({
      sessionId: prefix + "-session",
      grantId: prefix + "-grant",
      sequence: 1,
      requestedBytes: 1024,
      nowMs: NOW + 3,
      issuedAtMs: NOW + 3,
      expiresAtMs: NOW + 80_000_000,
      reportingCutoffAtMs: NOW + 80_600_000
    })).resolves.toMatchObject({ ok: true });
    await expect(stub.settleGrant({
      grantId: prefix + "-grant",
      reportId: prefix + "-report",
      bytesUp: 100,
      bytesDown: 200,
      observedAtMs: NOW + 4
    })).resolves.toMatchObject({ ok: true });

    const result = await dispatchQuotaOutboxScheduler(SCHEDULER_ENV, {
      nowMs: Date.now() + 2_000,
      maxLedgers: 25,
      batchSize: 100
    });
    expect(result.status).toBe("processed");
    const targetResult = result.results.find(item =>
      item.status !== "rejected" && item.ledgerKey === ledgerKey
    );
    expect(targetResult).toMatchObject({
      status: "processed",
      acknowledged: 4,
      deferred: 0,
      quarantined: 0
    });

    const dispositions = await DB.prepare(
      "SELECT event_id, disposition FROM quota_event_dispositions WHERE ledger_id = ? ORDER BY event_id"
    ).bind(ledgerKey).all<{ event_id: number; disposition: string }>();
    expect(dispositions.results).toEqual([
      { event_id: 1, disposition: "audit_only" },
      { event_id: 2, disposition: "audit_only" },
      { event_id: 3, disposition: "applied" },
      { event_id: 4, disposition: "applied" }
    ]);

    const lease = await DB.prepare(
      "SELECT reporting_state, reservation_state, consumed_reported_bytes, reservation_held_bytes FROM quota_leases WHERE id = ?"
    ).bind(prefix + "-grant").first<Record<string, unknown>>();
    expect(lease).toMatchObject({
      reporting_state: "finalized",
      reservation_state: "released",
      consumed_reported_bytes: 300,
      reservation_held_bytes: 0
    });
    const subscription = await DB.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>();
    expect(subscription).toEqual({ used_bytes: 300, reserved_bytes: 0 });
    const settlement = await DB.prepare(
      "SELECT bytes_up, bytes_down, reported_bytes FROM quota_grant_settlements WHERE grant_id = ?"
    ).bind(prefix + "-grant").first<Record<string, unknown>>();
    expect(settlement).toMatchObject({ bytes_up: 100, bytes_down: 200, reported_bytes: 300 });
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });

  it("preserves the committed scheduler result when lease cleanup fails", async () => {
    const prefix = "scheduler-cleanup-failure-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    await provision(subscriptionId);
    const failingCleanupDb = new Proxy(DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            const statement = target.prepare(query);
            if (!query.includes("SET lease_token = NULL, lease_until = 0")) return statement;
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return { run: async () => { throw new Error("simulated_scheduler_cleanup_failure"); } };
              }
            };
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === "function" ? member.bind(target) : member;
      }
    }) as unknown as D1Database;

    const predecessor = await DB.prepare(`
      SELECT MAX(subscription_id) AS subscription_id
        FROM quota_ledger_registry
       WHERE lifecycle_state IN ('active', 'revoked')
         AND subscription_id < ?
    `).bind(subscriptionId).first<{ subscription_id: string | null }>();
    const previousState = await DB.prepare(
      "SELECT updated_at, lease_until FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
    ).first<{ updated_at: number; lease_until: number }>();
    const nowMs = Math.max(
      Date.now() + 10_000,
      (previousState?.updated_at ?? 0) + 10_000,
      (previousState?.lease_until ?? 0) + 1
    );
    await DB.prepare(`
      UPDATE quota_outbox_scheduler_state
         SET cursor_subscription_id = ?,
             lease_token = NULL, lease_until = 0,
             updated_at = MAX(updated_at, ?)
       WHERE singleton_id = 1
    `).bind(predecessor?.subscription_id ?? null, nowMs).run();

    const result = await dispatchQuotaOutboxScheduler({
      DB: failingCleanupDb,
      QUOTA_LEDGER: SCHEDULER_ENV.QUOTA_LEDGER
    }, { nowMs: nowMs + 1, maxLedgers: 1, batchSize: 10 });

    expect(result).toMatchObject({ status: "processed", examinedLedgers: 1 });
    expect(result.results[0]).toMatchObject({ status: "processed", acknowledged: 1 });
    const pending = await env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName("subscription:" + subscriptionId)
    ).getPendingOutboxRaw(10);
    expect(pending).toHaveLength(0);
  });

});