import { env } from "cloudflare:workers";
import worker from "../src/index";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { provisionQuotaLedger, type QuotaLedgerProvisioningEnv } from "../src/services/quota-ledger-provisioning";

describe("VIRAN Worker entrypoint", () => {
  it("reports process health without claiming database readiness", async () => {
    const response = await exports.default.fetch(
      new Request("https://viran.test/health")
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      service: "viran",
      version: "0.1.0"
    });
  });

  it("supports HEAD health checks without a response body", async () => {
    const response = await exports.default.fetch(
      new Request("https://viran.test/health", { method: "HEAD" })
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it("rejects unsupported methods on the health endpoint", async () => {
    const response = await exports.default.fetch(
      new Request("https://viran.test/health", { method: "POST" })
    );

    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toEqual({
      error: "method_not_allowed"
    });
  });

  it("routes Telegram webhook requests through the Worker entrypoint", async () => {
    const response = await worker.fetch(
      new Request("https://viran.test/telegram/webhook", { method: "POST" }),
      {}
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "service_unavailable"
    });
  });

  it("keeps legacy shared-HMAC usage ingestion unavailable at the Worker boundary", async () => {
    const response = await worker.fetch(
      new Request("https://viran.test/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": "sha256=" + "a".repeat(64)
        },
        body: "{}"
      }),
      {
        DATA_PLANE_REPORT_HMAC_SECRET: "test-only-shared-hmac-secret-material-32-bytes",
        DB: {} as D1Database
      }
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("keeps the dedicated Ed25519 Usage ingress off the public Control Plane router without touching Quota Ledger", async () => {
    const bindings = new Proxy({
      DB: {} as D1Database
    }, {
      get(target, property, receiver) {
        if (property === "QUOTA_LEDGER") {
          throw new Error("public Usage ingress must not access Quota Ledger");
        }
        return Reflect.get(target, property, receiver);
      }
    });

    const response = await worker.fetch(
      new Request("https://viran.test/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": "ed25519=" + "A".repeat(86)
        },
        body: "{}"
      }),
      bindings
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("keeps the Provisioner challenge route hidden unless explicitly enabled", async () => {
    const response = await worker.fetch(
      new Request("https://viran.test/internal/data-plane/key-challenge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      }),
      {}
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("fails closed when the Provisioner challenge route is enabled without trusted bindings", async () => {
    const response = await worker.fetch(
      new Request("https://viran.test/internal/data-plane/key-challenge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      }),
      { VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED: "true" }
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "service_unavailable" });
  });

  it("does not expose unimplemented routes", async () => {
    const response = await exports.default.fetch(
      new Request("https://viran.test/admin")
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });
});


describe("VIRAN scheduled notification handler", () => {
  it("does not start dispatch when production bindings are absent", async () => {
    let waitUntilCalled = false;
    await worker.scheduled(
      { cron: "*/1 * * * *", scheduledTime: Date.now(), noRetry() {} },
      {},
      {
        waitUntil() {
          waitUntilCalled = true;
        },
        passThroughOnException() {}
      } as unknown as ExecutionContext
    );

    expect(waitUntilCalled).toBe(false);
  });

  it("does not start dispatch when the Telegram secret is absent", async () => {
    let waitUntilCalled = false;
    await worker.scheduled(
      { cron: "*/1 * * * *", scheduledTime: Date.now(), noRetry() {} },
      { DB: env.DB },
      {
        waitUntil() {
          waitUntilCalled = true;
        },
        passThroughOnException() {}
      } as unknown as ExecutionContext
    );

    expect(waitUntilCalled).toBe(false);
  });
});


describe("VIRAN scheduled quota Outbox orchestration", () => {
  it("projects a Grant through scheduled(), commits the D1 reservation, then ACKs the DO Outbox", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const now = Date.now() - 10_000;
    const prefix = "scheduled-handler-" + crypto.randomUUID();
    const ids = {
      user: prefix + "-user",
      product: prefix + "-product",
      version: prefix + "-version",
      order: prefix + "-order",
      item: prefix + "-item",
      subscription: prefix + "-subscription"
    };
    await db.batch([
      db.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)").bind(ids.user, now, now),
      db.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Scheduled test', 'active', ?, ?)").bind(ids.product, prefix + "-code", now, now),
      db.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 4096, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(ids.version, ids.product, now),
      db.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(ids.order, prefix + "-order-number", ids.user, prefix + "-order-key", now),
      db.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Scheduled test', 4096, 86400, 1000, 'IRR', 1, 1000, ?)").bind(ids.item, ids.order, ids.user, ids.product, ids.version, now),
      db.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 4096, 0, 0, ?, ?, ?, ?, ?)").bind(ids.subscription, ids.user, ids.item, now, now + 86_400_000, now, now, now)
    ]);
    const accountId = prefix + "-account";
    const workerId = prefix + "-worker";
    const assignmentId = prefix + "-assignment";
    await db.batch([
      db.prepare("INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, created_at, updated_at) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)").bind(accountId, prefix + "-label", prefix + "-cf-account", now, now),
      db.prepare("INSERT INTO workers (id, account_id, worker_name, status, protocol_capabilities_json, created_at, updated_at) VALUES (?, ?, ?, 'active', '{}', ?, ?)").bind(workerId, accountId, prefix + "-worker-name", now, now),
      db.prepare("INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)").bind(assignmentId, ids.subscription, workerId, accountId, prefix + "-assignment-key", now, now)
    ]);
    const provisionEnv: QuotaLedgerProvisioningEnv = {
      DB: db,
      QUOTA_LEDGER: env.QUOTA_LEDGER
    };
    const provisioned = await provisionQuotaLedger(provisionEnv, {
      subscriptionId: ids.subscription,
      nowMs: now + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const ledgerKey = "subscription:" + ids.subscription;
    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    await expect(stub.openSession({
      sessionId: prefix + "-session",
      assignmentId,
      workerId,
      sourceInstanceId: prefix + "-instance",
      measurementEpoch: prefix + "-epoch",
      nowMs: now + 2
    })).resolves.toMatchObject({ ok: true });
    await expect(stub.issueGrant({
      sessionId: prefix + "-session",
      grantId: prefix + "-grant",
      sequence: 1,
      requestedBytes: 1024,
      nowMs: now + 3,
      issuedAtMs: now + 3,
      expiresAtMs: now + 80_000_000,
      reportingCutoffAtMs: now + 80_600_000
    })).resolves.toMatchObject({ ok: true });

    const pending: Promise<unknown>[] = [];
    await worker.scheduled(
      { cron: "*/1 * * * *", scheduledTime: Date.now(), noRetry() {} },
      { DB: db, QUOTA_LEDGER: env.QUOTA_LEDGER },
      {
        waitUntil(promise: Promise<unknown>) { pending.push(promise); },
        passThroughOnException() {}
      } as unknown as ExecutionContext
    );
    expect(pending).toHaveLength(1);
    await Promise.all(pending);

    const dispositions = await db.prepare(
      "SELECT event_id, disposition FROM quota_event_dispositions WHERE ledger_id = ? ORDER BY event_id"
    ).bind(ledgerKey).all<{ event_id: number; disposition: string }>();
    expect(dispositions.results).toEqual([
      { event_id: 1, disposition: "audit_only" },
      { event_id: 2, disposition: "audit_only" },
      { event_id: 3, disposition: "applied" }
    ]);

    const lease = await db.prepare(
      "SELECT id, granted_bytes, reservation_state, reservation_held_bytes FROM quota_leases WHERE id = ?"
    ).bind(prefix + "-grant").first<{
      id: string; granted_bytes: number; reservation_state: string; reservation_held_bytes: number;
    }>();
    expect(lease).toEqual({
      id: prefix + "-grant",
      granted_bytes: 1024,
      reservation_state: "held",
      reservation_held_bytes: 1024
    });
    const subscription = await db.prepare(
      "SELECT reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(ids.subscription).first<{ reserved_bytes: number }>();
    expect(subscription?.reserved_bytes).toBe(1024);
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });
});
