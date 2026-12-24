import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { dispatchQuotaLedgerOutbox, type QuotaOutboxDispatcherEnv } from "../src/services/quota-ledger-outbox-dispatcher";
import { provisionQuotaLedger, type QuotaLedgerProvisioningEnv } from "../src/services/quota-ledger-provisioning";

const DB = env.PRODUCTION_MIGRATION_DB;
const DISPATCH_ENV: QuotaOutboxDispatcherEnv = { DB, QUOTA_LEDGER: env.QUOTA_LEDGER };
const PROVISION_ENV: QuotaLedgerProvisioningEnv = { DB, QUOTA_LEDGER: env.QUOTA_LEDGER };
const NOW = Date.now() - 10_000;

async function seedActiveSubscription(prefix: string): Promise<string> {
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
    DB.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Outbox cleanup test', 'active', ?, ?)").bind(ids.product, prefix + "-code", NOW, NOW),
    DB.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 4096, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(ids.version, ids.product, NOW),
    DB.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(ids.order, prefix + "-order-number", ids.user, prefix + "-order-key", NOW),
    DB.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Outbox cleanup test', 4096, 86400, 1000, 'IRR', 1, 1000, ?)").bind(ids.item, ids.order, ids.user, ids.product, ids.version, NOW),
    DB.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 4096, 0, 0, ?, ?, ?, ?, ?)").bind(ids.subscription, ids.user, ids.item, NOW, NOW + 86_400_000, NOW, NOW, NOW)
  ]);
  return ids.subscription;
}

describe("quota ledger Outbox claim cleanup", () => {
  it("preserves an acknowledged dispatch result when per-ledger claim release fails", async () => {
    const prefix = "claim-cleanup-failure-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const ledgerKey = "subscription:" + subscriptionId;
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const failingCleanupDb = new Proxy(DB, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            const statement = target.prepare(query);
            if (!query.includes("SET claim_token = NULL, claimed_until = 0")) return statement;
            return {
              bind: (...values: unknown[]) => {
                const bound = statement.bind(...values);
                return {
                  run: async () => {
                    void bound;
                    throw new Error("simulated_claim_cleanup_failure");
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

    const result = await dispatchQuotaLedgerOutbox({
      DB: failingCleanupDb,
      QUOTA_LEDGER: DISPATCH_ENV.QUOTA_LEDGER
    }, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });

    expect(result).toMatchObject({
      status: "processed",
      ledgerKey,
      examined: 1,
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });

    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);

    const claim = await DB.prepare(
      "SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ claim_token: string | null; claimed_until: number }>();
    expect(claim?.claim_token).toBeTruthy();
    expect(claim?.claimed_until).toBeGreaterThan(Date.now());
  });
});
