import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  provisionQuotaLedger,
  type QuotaLedgerProvisioningEnv
} from "../src/services/quota-ledger-provisioning";

const NOW = 1_800_000_000_000;
const DB = env.PRODUCTION_MIGRATION_DB;
const PROVISIONING_ENV: QuotaLedgerProvisioningEnv = {
  DB,
  QUOTA_LEDGER: env.QUOTA_LEDGER
};

async function seedSubscription(prefix: string, status = "active") {
  const ids = {
    user: prefix + "-user",
    product: prefix + "-product",
    version: prefix + "-version",
    order: prefix + "-order",
    item: prefix + "-item",
    subscription: prefix + "-subscription"
  };
  await DB.batch([
    DB.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)").bind(ids.user, NOW, NOW),
    DB.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Provision test', 'active', ?, ?)").bind(ids.product, prefix + "-code", NOW, NOW),
    DB.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 4096, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(ids.version, ids.product, NOW),
    DB.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(ids.order, prefix + "-order-number", ids.user, prefix + "-order-key", NOW),
    DB.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Provision test', 4096, 86400, 1000, 'IRR', 1, 1000, ?)").bind(ids.item, ids.order, ids.user, ids.product, ids.version, NOW),
    DB.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, ?, 4096, 0, 0, ?, ?, ?, ?, ?)").bind(ids.subscription, ids.user, ids.item, status, NOW, NOW + 86_400_000, NOW, NOW, NOW)
  ]);
  return ids.subscription;
}

function ledgerStub(subscriptionId: string) {
  const key = `subscription:${subscriptionId}`;
  return env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(key));
}

async function registryRow(subscriptionId: string) {
  return DB.prepare(
    "SELECT subscription_id, ledger_key, lifecycle_state, diagnostic_code FROM quota_ledger_registry WHERE subscription_id = ?"
  ).bind(subscriptionId).first<{
    subscription_id: string;
    ledger_key: string;
    lifecycle_state: string;
    diagnostic_code: string | null;
  }>();
}

describe("quota ledger provisioning saga", () => {
  it("creates one deterministic ledger and activates its registry row", async () => {
    const subscriptionId = await seedSubscription("ledger-provision-" + crypto.randomUUID());
    const result = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });

    expect(result).toEqual({
      status: "provisioned",
      subscriptionId,
      ledgerKey: `subscription:${subscriptionId}`
    });
    const row = await registryRow(subscriptionId);
    expect(row).toMatchObject({
      subscription_id: subscriptionId,
      ledger_key: `subscription:${subscriptionId}`,
      lifecycle_state: "active",
      diagnostic_code: null
    });
    await expect(ledgerStub(subscriptionId).getState()).resolves.toMatchObject({
      subscriptionId,
      limitBytes: 4096,
      consumedBytes: 0,
      reservedBytes: 0,
      expiresAtMs: NOW + 86_400_000,
      status: "active"
    });
  });

  it("is idempotent and reuses the same Durable Object on retry", async () => {
    const subscriptionId = await seedSubscription("ledger-retry-" + crypto.randomUUID());
    const first = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    const second = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId,
      nowMs: NOW + 2
    });

    expect(first.status).toBe("provisioned");
    expect(second.status).toBe("already_active");
    expect(await registryRow(subscriptionId)).toMatchObject({
      lifecycle_state: "active",
      ledger_key: `subscription:${subscriptionId}`
    });
    const state = await ledgerStub(subscriptionId).getState();
    expect(state?.subscriptionId).toBe(subscriptionId);
  });

  it("reconciles a provisioning row after the DO was initialized before a crash", async () => {
    const subscriptionId = await seedSubscription("ledger-crash-" + crypto.randomUUID());
    const key = `subscription:${subscriptionId}`;
    await DB.prepare(`
      INSERT INTO quota_ledger_registry (
        subscription_id, ledger_key, lifecycle_state, created_at, updated_at
      ) VALUES (?, ?, 'reconciling', ?, ?)
    `).bind(subscriptionId, key, NOW, NOW).run();

    await ledgerStub(subscriptionId).createLedger(
      subscriptionId,
      4096,
      NOW + 86_400_000
    );

    const result = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId,
      nowMs: NOW + 5
    });
    expect(result).toMatchObject({ status: "reconciled", subscriptionId, ledgerKey: key });
    expect(await registryRow(subscriptionId)).toMatchObject({ lifecycle_state: "active" });
  });

  it("quarantines a deterministic DO whose embedded subscription identity differs", async () => {
    const subscriptionId = await seedSubscription("ledger-forged-" + crypto.randomUUID());
    await ledgerStub(subscriptionId).createLedger(
      "different-subscription",
      4096,
      NOW + 86_400_000
    );

    const result = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(result).toEqual({ status: "rejected", code: "ledger_identity_mismatch" });
    expect(await registryRow(subscriptionId)).toMatchObject({
      lifecycle_state: "quarantined",
      diagnostic_code: "ledger_identity_mismatch"
    });
  });

  it("does not claim a ledger for an inactive subscription", async () => {
    const subscriptionId = await seedSubscription(
      "ledger-inactive-" + crypto.randomUUID(),
      "cancelled"
    );
    const result = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });

    expect(result).toEqual({ status: "rejected", code: "subscription_inactive" });
    expect(await registryRow(subscriptionId)).toBeNull();
  });

  it("rejects malformed input before touching D1 or the DO namespace", async () => {
    const result = await provisionQuotaLedger(PROVISIONING_ENV, {
      subscriptionId: "",
      nowMs: NOW
    });
    expect(result).toEqual({ status: "rejected", code: "invalid_input" });
  });
});
