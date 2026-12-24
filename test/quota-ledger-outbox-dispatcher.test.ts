import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  dispatchQuotaLedgerOutbox,
  releaseClaim,
  renewClaim,
  type QuotaOutboxDispatcherEnv
} from "../src/services/quota-ledger-outbox-dispatcher";
import { applyQuotaFinancialOutboxEvent } from "../src/services/quota-ledger-outbox-projection";
import { parseQuotaOutboxPayload, type QuotaOutboxRawEvent } from "../src/providers/worker-native/quota-ledger-do";
import {
  provisionQuotaLedger,
  type QuotaLedgerProvisioningEnv
} from "../src/services/quota-ledger-provisioning";

const DB = env.PRODUCTION_MIGRATION_DB;
const DISPATCH_ENV: QuotaOutboxDispatcherEnv = {
  DB,
  QUOTA_LEDGER: env.QUOTA_LEDGER
};
const PROVISION_ENV: QuotaLedgerProvisioningEnv = {
  DB,
  QUOTA_LEDGER: env.QUOTA_LEDGER
};
const NOW = Date.now() - 10_000;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map(key =>
      JSON.stringify(key) + ":" + stableJson(record[key])
    ).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function reverseJsonObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseJsonObjectKeys);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).reverse().map(key => [key, reverseJsonObjectKeys(record[key])])
    );
  }
  return value;
}

async function outboxPayloadHash(event: {
  eventId: number; eventType: string; payloadJson: string; createdAtMs: number;
}): Promise<string> {
  const payload = JSON.parse(event.payloadJson) as unknown;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    stableJson({
      eventId: event.eventId,
      eventType: event.eventType,
      payload,
      createdAtMs: event.createdAtMs
    })
  ));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function seedReceivedDisposition(
  ledgerKey: string,
  subscriptionId: string,
  event: { eventId: number; eventType: string; payloadJson: string; createdAtMs: number },
  payloadHash: string
) {
  const payload = parseQuotaOutboxPayload(event.payloadJson);
  await DB.prepare(`
    INSERT INTO quota_event_dispositions (
      id, ledger_id, event_id, event_type, schema_version, subscription_id,
      idempotency_key, payload_hash, payload_json, disposition, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?)
  `).bind(
    crypto.randomUUID(), ledgerKey, event.eventId, event.eventType,
    payload.schemaVersion, subscriptionId,
    `quota-ledger:${ledgerKey}:event:${event.eventId}`,
    payloadHash, event.payloadJson, Date.now()
  ).run();
}

async function seedAssignment(subscriptionId: string, prefix: string) {
  const accountId = prefix + "-account";
  const workerId = prefix + "-worker";
  const assignmentId = prefix + "-assignment";
  await DB.batch([
    DB.prepare("INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, created_at, updated_at) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)").bind(accountId, prefix + "-label", prefix + "-cf-account", NOW, NOW),
    DB.prepare("INSERT INTO workers (id, account_id, worker_name, status, protocol_capabilities_json, created_at, updated_at) VALUES (?, ?, ?, 'active', '{}', ?, ?)").bind(workerId, accountId, prefix + "-worker-name", NOW, NOW),
    DB.prepare("INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)").bind(assignmentId, subscriptionId, workerId, accountId, prefix + "-assignment-key", NOW, NOW)
  ]);
  return { assignmentId, workerId };
}

async function createIssuedGrant(subscriptionId: string, prefix: string) {
  const identity = await seedAssignment(subscriptionId, prefix);
  const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
    subscriptionId,
    nowMs: NOW + 1
  });
  expect(provisioned.status).toBe("provisioned");
  const stub = env.QUOTA_LEDGER.get(
    env.QUOTA_LEDGER.idFromName(`subscription:${subscriptionId}`)
  );
  const sessionId = prefix + "-session";
  const grantId = prefix + "-grant";
  const sourceInstanceId = prefix + "-instance";
  const measurementEpoch = prefix + "-epoch";
  await expect(stub.openSession({
    sessionId,
    assignmentId: identity.assignmentId,
    workerId: identity.workerId,
    sourceInstanceId,
    measurementEpoch,
    nowMs: NOW + 2
  })).resolves.toMatchObject({ ok: true });
  await expect(stub.issueGrant({
    sessionId,
    grantId,
    sequence: 1,
    requestedBytes: 1024,
    nowMs: NOW + 3,
    issuedAtMs: NOW + 3,
    expiresAtMs: NOW + 80_000_000,
    reportingCutoffAtMs: NOW + 80_600_000
  })).resolves.toMatchObject({ ok: true });
  return { stub, grantId, sessionId, ...identity };
}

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
    DB.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Outbox test', 'active', ?, ?)").bind(id.product, prefix + "-code", NOW, NOW),
    DB.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 4096, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(id.version, id.product, NOW),
    DB.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(id.order, prefix + "-order-number", id.user, prefix + "-order-key", NOW),
    DB.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Outbox test', 4096, 86400, 1000, 'IRR', 1, 1000, ?)").bind(id.item, id.order, id.user, id.product, id.version, NOW),
    DB.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 4096, 0, 0, ?, ?, ?, ?, ?)").bind(id.subscription, id.user, id.item, NOW, NOW + 86_400_000, NOW, NOW, NOW)
  ]);
  return id.subscription;
}

describe("quota ledger Outbox dispatch admission", () => {
  it("durably marks audit-only ledger creation and ACKs only after D1 disposition commit", async () => {
    const subscriptionId = await seedActiveSubscription("outbox-audit-" + crypto.randomUUID());
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: NOW + 2
    });
    expect(result).toMatchObject({
      status: "processed",
      examined: 1,
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });

    const disposition = await DB.prepare(`
      SELECT event_type, disposition, payload_hash, processed_at
        FROM quota_event_dispositions
       WHERE ledger_id = ? AND event_id = 1
    `).bind(`subscription:${subscriptionId}`).first<{
      event_type: string;
      disposition: string;
      payload_hash: string;
      processed_at: number;
    }>();
    expect(disposition).toMatchObject({
      event_type: "ledger.created",
      disposition: "audit_only"
    });
    // The dispatcher advances its authoritative processing clock while it
    // runs; assert the lower bound rather than assuming zero elapsed time.
    expect(disposition?.processed_at).toBeGreaterThanOrEqual(NOW + 2);
    expect(disposition?.payload_hash).toMatch(/^[a-f0-9]{64}$/);

    const stub = env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName(`subscription:${subscriptionId}`)
    );
    await expect(stub.getPendingOutbox(10)).resolves.toHaveLength(0);
    const claim = await DB.prepare(
      "SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
    ).bind(`subscription:${subscriptionId}`).first<{
      claim_token: string | null;
      claimed_until: number;
    }>();
    expect(claim).toEqual({ claim_token: null, claimed_until: 0 });
  });

  it("preserves unknown-ledger Outbox evidence without creating trusted accounting state or ACKing", async () => {
    const subscriptionId = "orphan-ledger-" + crypto.randomUUID();
    const ledgerKey = `subscription:${subscriptionId}`;
    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    await stub.createLedger(subscriptionId, 4096, NOW + 86_400_000);

    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: NOW + 3
    });
    expect(result).toMatchObject({
      status: "unknown_ledger",
      code: "orphan_events_quarantined"
    });

    const evidence = await DB.prepare(`
      SELECT ledger_id, event_id, event_type, claimed_subscription_id,
             quarantine_code, payload_hash
        FROM quota_dispatch_orphan_quarantine
       WHERE ledger_id = ? AND event_id = 1
    `).bind(ledgerKey).first<{
      ledger_id: string;
      event_id: number;
      event_type: string;
      claimed_subscription_id: string;
      quarantine_code: string;
      payload_hash: string;
    }>();
    expect(evidence).toMatchObject({
      ledger_id: ledgerKey,
      event_id: 1,
      event_type: "ledger.created",
      claimed_subscription_id: subscriptionId,
      quarantine_code: "registry_not_found"
    });
    expect(evidence?.payload_hash).toMatch(/^[a-f0-9]{64}$/);
    await expect(stub.getPendingOutbox(10)).resolves.toHaveLength(1);
    expect(await DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_inbox WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ count: number }>()).toMatchObject({ count: 0 });
  });
  it("does not project or ACK a financial event when the scheduler heartbeat is lost", async () => {
    const prefix = "outbox-heartbeat-lost-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    let heartbeats = 0;

    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: Date.now() + 1_000,
      heartbeat: async () => {
        heartbeats++;
        // The two audit events are durably recorded and ACKed. Refuse the
        // heartbeat immediately before the grant's financial projection.
        return heartbeats < 6;
      }
    });

    expect(heartbeats).toBe(6);
    expect(result).toMatchObject({
      status: "processed",
      examined: 3,
      acknowledged: 2,
      deferred: 1,
      quarantined: 0
    });

    const ledgerKey = `subscription:${subscriptionId}`;
    const disposition = await DB.prepare(`
      SELECT disposition, inbox_id
        FROM quota_event_dispositions
       WHERE ledger_id = ? AND event_id = 3
    `).bind(ledgerKey).first<{ disposition: string; inbox_id: string | null }>();
    expect(disposition).toMatchObject({ disposition: "received", inbox_id: null });

    const financialRows = await DB.prepare(`
      SELECT
        (SELECT COUNT(*) FROM quota_event_inbox WHERE ledger_id = ? AND event_id = 3) AS inbox_count,
        (SELECT COUNT(*) FROM quota_leases WHERE id = ?) AS lease_count
    `).bind(ledgerKey, grant.grantId).first<{
      inbox_count: number;
      lease_count: number;
    }>();
    expect(financialRows).toEqual({ inbox_count: 0, lease_count: 0 });

    const pending = await grant.stub.getPendingOutboxRaw(10);
    expect(pending.map(event => event.eventId)).toContain(3);
  });

  it("projects grant issuance atomically into a held D1 lease before acknowledging", async () => {
    const prefix = "outbox-issued-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: Date.now() + 1_000
    });
    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 3,
      deferred: 0,
      quarantined: 0
    });
    const lease = await DB.prepare(`
      SELECT id, reporting_mode, reporting_state, reservation_state,
             granted_bytes, reservation_held_bytes
        FROM quota_leases WHERE id = ?
    `).bind(grant.grantId).first<Record<string, unknown>>();
    expect(lease).toMatchObject({
      id: grant.grantId,
      reporting_mode: "quota_do_final",
      reporting_state: "pending",
      reservation_state: "held",
      granted_bytes: 1024,
      reservation_held_bytes: 1024
    });
    await expect(DB.prepare(
      "SELECT reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ reserved_bytes: number }>()).resolves.toMatchObject({
      reserved_bytes: 1024
    });
    const inbox = await DB.prepare(
      "SELECT event_type, status, aggregate_id FROM quota_event_inbox WHERE ledger_id = ? AND aggregate_id = ?"
    ).bind(`subscription:${subscriptionId}`, grant.grantId).first<Record<string, unknown>>();
    expect(inbox).toMatchObject({
      event_type: "quota.grant.issued",
      status: "applied",
      aggregate_id: grant.grantId
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });

  it("settles real upload plus download bytes and releases the held reservation atomically", async () => {
    const prefix = "outbox-settled-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const settled = await grant.stub.settleGrant({
      grantId: grant.grantId,
      reportId: prefix + "-report",
      bytesUp: 100,
      bytesDown: 200,
      observedAtMs: NOW + 4
    });
    expect(settled).toMatchObject({ ok: true });
    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: Date.now() + 1_000
    });
    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 4,
      deferred: 0,
      quarantined: 0
    });
    const lease = await DB.prepare(
      "SELECT reporting_state, reservation_state, consumed_reported_bytes, reservation_held_bytes FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<Record<string, unknown>>();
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
    ).bind(grant.grantId).first<Record<string, unknown>>();
    expect(settlement).toMatchObject({ bytes_up: 100, bytes_down: 200, reported_bytes: 300 });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });

  it("defers settlement delivered before grant issuance and does not advance the Outbox", async () => {
    const prefix = "outbox-settlement-before-issuance-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    // Commit the ledger/session audit events, leaving only grant.issued pending.
    const audit = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
    });
    expect(audit).toMatchObject({
      status: "processed", acknowledged: 2, deferred: 0, quarantined: 0
    });

    await expect(grant.stub.settleGrant({
      grantId: grant.grantId,
      reportId: prefix + "-report",
      bytesUp: 100,
      bytesDown: 200,
      observedAtMs: NOW + 4
    })).resolves.toMatchObject({ ok: true });

    const actualPending = await grant.stub.getPendingOutboxRaw(10);
    expect(actualPending.map(event => event.eventType)).toEqual([
      "grant.issued", "grant.settled"
    ]);
    const issuedEvent = actualPending[0];
    const settlementEvent = actualPending[1];

    // Simulate an adapter returning a later settlement before its prerequisite
    // grant.issued event. The real Durable Object queue remains unchanged.
    const reorderedNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: DurableObjectId) => {
        const eventStub = env.QUOTA_LEDGER.get(id);
        return {
          getPendingOutboxRaw: async (limit: number) => {
            const events = await eventStub.getPendingOutboxRaw(limit);
            return [events[1], events[0]].filter(Boolean).slice(0, limit);
          },
          markOutboxDelivered: (eventId: number, nowMs: number) =>
            eventStub.markOutboxDelivered(eventId, nowMs)
        };
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const result = await dispatchQuotaLedgerOutbox({
      DB, QUOTA_LEDGER: reorderedNamespace
    }, {
      ledgerKey, nowMs: Date.now() + 2_000, batchSize: 2
    });

    expect(result).toMatchObject({
      status: "processed",
      examined: 1,
      acknowledged: 0,
      deferred: 1,
      quarantined: 0
    });
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_grant_settlements WHERE grant_id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_inbox WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(
      "SELECT disposition FROM quota_event_dispositions WHERE ledger_id = ? AND event_id = ?"
    ).bind(ledgerKey, settlementEvent.eventId).first<{ disposition: string }>())      .resolves.toMatchObject({ disposition: "received" });

    const stillPending = await grant.stub.getPendingOutboxRaw(10);
    expect(stillPending.map(event => event.eventId)).toEqual([
      issuedEvent.eventId, settlementEvent.eventId
    ]);
  });

  it("retains uncertain reservation when revoking a ledger and applies events in order", async () => {
    const prefix = "outbox-revoked-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    await expect(grant.stub.markGrantUncertain(grant.grantId)).resolves.toMatchObject({ ok: true });
    await grant.stub.revoke();
    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: Date.now() + 1_000
    });
    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 5,
      deferred: 0,
      quarantined: 0
    });
    const lease = await DB.prepare(
      "SELECT status, reporting_state, reservation_state, reservation_held_bytes FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<Record<string, unknown>>();
    expect(lease).toMatchObject({
      status: "revoked",
      reporting_state: "uncertain",
      reservation_state: "held",
      reservation_held_bytes: 1024
    });
    await expect(DB.prepare(
      "SELECT reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ reserved_bytes: number }>()).resolves.toMatchObject({
      reserved_bytes: 1024
    });
    await expect(DB.prepare(
      "SELECT lifecycle_state FROM quota_ledger_registry WHERE subscription_id = ?"
    ).bind(subscriptionId).first<{ lifecycle_state: string }>()).resolves.toMatchObject({
      lifecycle_state: "revoked"
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });


  it("replays a committed D1 projection and ACKs the still-pending DO event without double accounting", async () => {
    const prefix = "outbox-replay-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    const first = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
    });
    expect(first).toMatchObject({ status: "processed", examined: 2, acknowledged: 2 });

    const pending = await grant.stub.getPendingOutboxRaw(10);
    expect(pending).toHaveLength(1);
    const event = pending[0];
    const payload = parseQuotaOutboxPayload(event.payloadJson);
    if (payload.schemaVersion !== 2) throw new Error("expected schema v2 outbox payload");
    const payloadHash = await outboxPayloadHash(event);
    await seedReceivedDisposition(ledgerKey, subscriptionId, event, payloadHash);

    const nowMs = Date.now() + 2_000;
    const claimToken = "replay-claim-" + crypto.randomUUID();
    await DB.prepare(`
      UPDATE quota_ledger_dispatch_claims
         SET claim_token = ?, claimed_until = ?, updated_at = ?
       WHERE ledger_id = ?
    `).bind(claimToken, nowMs + 30_000, nowMs, ledgerKey).run();

    const projection = await applyQuotaFinancialOutboxEvent({ DB }, {
      ledgerKey, subscriptionId, claimToken, event, payload, payloadHash, nowMs
    });
    expect(projection.status).toBe("applied");
    // Simulate process loss after D1 commit but before the DO ACK.
    await DB.prepare(`
      UPDATE quota_ledger_dispatch_claims
         SET claim_token = NULL, claimed_until = 0, updated_at = ?
       WHERE ledger_id = ? AND claim_token = ?
    `).bind(nowMs + 1, ledgerKey, claimToken).run();

    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    const replay = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: nowMs + 2_000
    });
    expect(replay).toMatchObject({
      status: "processed", examined: 1, acknowledged: 1, deferred: 0, quarantined: 0
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 1 });
    await expect(DB.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>()).resolves.toEqual({
      used_bytes: 0, reserved_bytes: 1024
    });
  });

  it("rolls back Inbox and financial rows when a settlement trigger rejects the D1 batch", async () => {
    const prefixA = "outbox-rollback-a-" + crypto.randomUUID();
    const subscriptionA = await seedActiveSubscription(prefixA);
    const grantA = await createIssuedGrant(subscriptionA, prefixA);
    const ledgerA = `subscription:${subscriptionA}`;
    await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: ledgerA, nowMs: Date.now() + 1_000
    });
    const reportId = prefixA + "-shared-report";
    await expect(grantA.stub.settleGrant({
      grantId: grantA.grantId, reportId, bytesUp: 100, bytesDown: 200,
      observedAtMs: NOW + 4
    })).resolves.toMatchObject({ ok: true });
    const settledA = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: ledgerA, nowMs: Date.now() + 2_000
    });
    expect(settledA).toMatchObject({ status: "processed", deferred: 0, quarantined: 0 });

    const prefixB = "outbox-rollback-b-" + crypto.randomUUID();
    const subscriptionB = await seedActiveSubscription(prefixB);
    const grantB = await createIssuedGrant(subscriptionB, prefixB);
    const ledgerB = `subscription:${subscriptionB}`;
    await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: ledgerB, nowMs: Date.now() + 3_000
    });
    await expect(grantB.stub.settleGrant({
      grantId: grantB.grantId, reportId, bytesUp: 50, bytesDown: 50,
      observedAtMs: NOW + 4
    })).resolves.toMatchObject({ ok: true });

    const failed = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: ledgerB, nowMs: Date.now() + 4_000
    });
    expect(failed).toMatchObject({
      status: "processed", deferred: 1, quarantined: 0
    });

    const pending = await grantB.stub.getPendingOutboxRaw(10);
    expect(pending).toHaveLength(1);
    expect(pending[0].eventType).toBe("grant.settled");
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_inbox WHERE ledger_id = ? AND event_type = 'quota.grant.settled'"
    ).bind(ledgerB).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_grant_settlements WHERE grant_id = ?"
    ).bind(grantB.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(
      "SELECT disposition FROM quota_event_dispositions WHERE ledger_id = ? AND event_id = ?"
    ).bind(ledgerB, pending[0].eventId).first<{ disposition: string }>()).resolves.toMatchObject({
      disposition: "received"
    });
    await expect(DB.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionB).first<{ used_bytes: number; reserved_bytes: number }>()).resolves.toEqual({
      used_bytes: 0, reserved_bytes: 1024
    });
  });

  it("does not create Inbox or lease state when the projection claim belongs to a newer dispatcher", async () => {
    const prefix = "outbox-stale-claim-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;
    await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
    });
    const pending = await grant.stub.getPendingOutboxRaw(10);
    expect(pending).toHaveLength(1);
    const event = pending[0];
    const payload = parseQuotaOutboxPayload(event.payloadJson);
    if (payload.schemaVersion !== 2) throw new Error("expected schema v2 outbox payload");
    const payloadHash = await outboxPayloadHash(event);
    await seedReceivedDisposition(ledgerKey, subscriptionId, event, payloadHash);

    const nowMs = Date.now() + 2_000;
    const currentToken = "current-claim-" + crypto.randomUUID();
    await DB.prepare(`
      UPDATE quota_ledger_dispatch_claims
         SET claim_token = ?, claimed_until = ?, updated_at = ?
       WHERE ledger_id = ?
    `).bind(currentToken, nowMs + 30_000, nowMs, ledgerKey).run();

    const stale = await applyQuotaFinancialOutboxEvent({ DB }, {
      ledgerKey, subscriptionId, claimToken: "stale-claim-token",
      event, payload, payloadHash, nowMs
    });
    expect(stale).toMatchObject({ status: "deferred", code: "claim_lost" });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_inbox WHERE ledger_id = ? AND event_id = ?"
    ).bind(ledgerKey, event.eventId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
  });

  it("records durable conflict evidence and does not ACK a payload whose hash differs from its received disposition", async () => {
    const prefix = "outbox-conflict-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    const first = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 2
    });
    expect(first).toMatchObject({
      status: "processed",
      examined: 2,
      acknowledged: 2,
      deferred: 0,
      quarantined: 0
    });

    const pending = await grant.stub.getPendingOutboxRaw(10);
    expect(pending).toHaveLength(1);
    const event = pending[0];
    expect(event.eventType).toBe("grant.issued");
    const payload = JSON.parse(event.payloadJson) as { schemaVersion: number };
    const conflictingHash = "0".repeat(64);

    await DB.prepare(`
      INSERT INTO quota_event_dispositions (
        id, ledger_id, event_id, event_type, schema_version, subscription_id,
        idempotency_key, payload_hash, payload_json, disposition, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?)
    `).bind(
      crypto.randomUUID(), ledgerKey, event.eventId, event.eventType,
      payload.schemaVersion, subscriptionId,
      `quota-ledger:${ledgerKey}:event:${event.eventId}`,
      conflictingHash, event.payloadJson, Date.now()
    ).run();

    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: Date.now() + 2_000
    });
    expect(result).toMatchObject({
      status: "processed",
      examined: 1,
      acknowledged: 0,
      deferred: 1,
      quarantined: 1
    });

    const conflict = await DB.prepare(`
      SELECT original_payload_hash, conflicting_payload_hash, conflict_code
        FROM quota_event_conflicts
       WHERE ledger_id = ? AND event_id = ?
    `).bind(ledgerKey, event.eventId).first<{
      original_payload_hash: string;
      conflicting_payload_hash: string;
      conflict_code: string;
    }>();
    expect(conflict).toMatchObject({
      original_payload_hash: conflictingHash,
      conflict_code: "payload_hash_mismatch"
    });
    expect(conflict?.conflicting_payload_hash).toMatch(/^[a-f0-9]{64}$/);
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
  });


  it("projects the first grant from atomic session admission through the session.admitted event", async () => {
    const prefix = "outbox-admitted-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const identity = await seedAssignment(subscriptionId, prefix);
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const stub = env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName(`subscription:${subscriptionId}`)
    );
    const sessionId = prefix + "-session";
    const grantId = prefix + "-first-grant";
    await expect(stub.admitSession({
      sessionId,
      assignmentId: identity.assignmentId,
      workerId: identity.workerId,
      sourceInstanceId: prefix + "-instance",
      measurementEpoch: prefix + "-epoch",
      grantId,
      requestedBytes: 1024,
      nowMs: NOW + 2,
      issuedAtMs: NOW + 2,
      expiresAtMs: NOW + 80_000_000,
      reportingCutoffAtMs: NOW + 80_600_000
    })).resolves.toMatchObject({ ok: true });

    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: Date.now() + 1_000
    });
    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 2,
      deferred: 0,
      quarantined: 0
    });

    const lease = await DB.prepare(`
      SELECT id, reporting_mode, reporting_state, reservation_state,
             granted_bytes, reservation_held_bytes
        FROM quota_leases WHERE id = ?
    `).bind(grantId).first<Record<string, unknown>>();
    expect(lease).toMatchObject({
      id: grantId,
      reporting_mode: "quota_do_final",
      reporting_state: "pending",
      reservation_state: "held",
      granted_bytes: 1024,
      reservation_held_bytes: 1024
    });
    await expect(DB.prepare(
      "SELECT reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ reserved_bytes: number }>()).resolves.toMatchObject({
      reserved_bytes: 1024
    });
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });


  it("blocks a live competing claim and reclaims an expired claim before dispatch", async () => {
    const prefix = "outbox-claim-recovery-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");
    const ledgerKey = `subscription:${subscriptionId}`;
    const claimNow = Date.now() + 1_000;
    const oldToken = "old-owner-" + crypto.randomUUID();

    await DB.prepare(`
      INSERT INTO quota_ledger_dispatch_claims (
        ledger_id, claim_token, claimed_until, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ledger_id) DO UPDATE SET
        claim_token = excluded.claim_token,
        claimed_until = excluded.claimed_until,
        updated_at = excluded.updated_at
    `).bind(ledgerKey, oldToken, claimNow + 60_000, claimNow, claimNow).run();

    const blocked = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: claimNow + 1
    });
    expect(blocked).toMatchObject({
      status: "busy",
      code: "dispatch_claim_held"
    });
    const stub = env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName(ledgerKey)
    );
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);

    const expiredAt = claimNow + 60_001;
    await DB.prepare(`
      UPDATE quota_ledger_dispatch_claims
         SET claimed_until = ?, updated_at = ?
       WHERE ledger_id = ? AND claim_token = ?
    `).bind(expiredAt - 1, expiredAt - 1, ledgerKey, oldToken).run();

    const recovered = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: expiredAt
    });
    expect(recovered).toMatchObject({
      status: "processed",
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
    const claim = await DB.prepare(
      "SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ claim_token: string | null; claimed_until: number }>();
    expect(claim).toEqual({ claim_token: null, claimed_until: 0 });
  });


  it("allows only one of two truly concurrent dispatchers to claim the same ledger", async () => {
    const prefix = "outbox-concurrent-claim-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");
    const ledgerKey = `subscription:${subscriptionId}`;
    const nowMs = Date.now() + 1_000;
    const [first, second] = await Promise.all([
      dispatchQuotaLedgerOutbox(DISPATCH_ENV, { ledgerKey, nowMs }),
      dispatchQuotaLedgerOutbox(DISPATCH_ENV, { ledgerKey, nowMs })
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual(["busy", "processed"]);
    const processed = first.status === "processed" ? first : second;
    expect(processed).toMatchObject({
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });

    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_dispositions WHERE ledger_id = ? AND disposition = 'audit_only'"
    ).bind(ledgerKey).first<{ count: number }>()).resolves.toMatchObject({ count: 1 });
  });

  it("renews the per-ledger claim while a multi-event dispatch is still progressing", async () => {
    const prefix = "outbox-claim-renewal-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;
    const observedClaimExpiries: number[] = [];

    const delayedNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: ReturnType<typeof env.QUOTA_LEDGER.idFromName>) => {
        const stub = env.QUOTA_LEDGER.get(id);
        return new Proxy(stub, {
          get(target, property) {
            if (property === "markOutboxDelivered") {
              return async (eventId: number, deliveredAtMs: number) => {
                await new Promise(resolve => setTimeout(resolve, 60));
                const acknowledged = await target.markOutboxDelivered(eventId, deliveredAtMs);
                const claim = await DB.prepare(
                  "SELECT claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
                ).bind(ledgerKey).first<{ claimed_until: number }>();
                observedClaimExpiries.push(claim?.claimed_until ?? 0);
                return acknowledged;
              };
            }
            return Reflect.get(target, property, target);
          }
        });
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const result = await dispatchQuotaLedgerOutbox({
      DB,
      QUOTA_LEDGER: delayedNamespace
    }, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10,
      claimTtlMs: 1_000
    });

    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 3,
      deferred: 0,
      quarantined: 0
    });
    expect(observedClaimExpiries).toHaveLength(3);
    expect(observedClaimExpiries[1]).toBeGreaterThan(observedClaimExpiries[0]);
    expect(observedClaimExpiries[2]).toBeGreaterThan(observedClaimExpiries[1]);
    await expect(DB.prepare(
      "SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ claim_token: string | null; claimed_until: number }>()).resolves.toEqual({
      claim_token: null,
      claimed_until: 0
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });


  it("prevents stale claim owners from renewing or releasing a replacement owner claim", async () => {
    const prefix = "claim-fence-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    const ledgerKey = `subscription:${subscriptionId}`;
    const nowMs = Date.now();
    const staleToken = "stale-owner-" + crypto.randomUUID();
    const replacementToken = "replacement-owner-" + crypto.randomUUID();
    const replacementExpiry = nowMs + 60_000;

    await DB.prepare("INSERT INTO quota_ledger_dispatch_claims (ledger_id, claim_token, claimed_until, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(ledgerKey, replacementToken, replacementExpiry, nowMs, nowMs).run();

    await expect(renewClaim(DB, ledgerKey, staleToken, nowMs + 1, 30_000)).resolves.toBe(false);
    await releaseClaim(DB, ledgerKey, staleToken, nowMs + 2);

    const afterStaleOwner = await DB.prepare(
      "SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ claim_token: string | null; claimed_until: number }>();
    expect(afterStaleOwner).toEqual({ claim_token: replacementToken, claimed_until: replacementExpiry });

    await expect(renewClaim(DB, ledgerKey, replacementToken, nowMs + 3, 30_000)).resolves.toBe(true);
    const afterCurrentOwner = await DB.prepare(
      "SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ claim_token: string | null; claimed_until: number }>();
    expect(afterCurrentOwner).toEqual({ claim_token: replacementToken, claimed_until: nowMs + 3 + 30_000 });
  });;


  it("does not ACK when D1 commits a projection but the commit response times out ambiguously", async () => {
    const prefix = "outbox-ambiguous-d1-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;
    let loseFirstBatchResponse = true;

    const ambiguousDb = new Proxy(DB, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const committed = await target.batch(statements);
            if (loseFirstBatchResponse) {
              loseFirstBatchResponse = false;
              throw new Error("simulated D1 response timeout after commit");
            }
            return committed;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const ambiguousResult = await dispatchQuotaLedgerOutbox({
      DB: ambiguousDb,
      QUOTA_LEDGER: env.QUOTA_LEDGER
    }, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });

    expect(ambiguousResult).toMatchObject({
      status: "processed",
      deferred: 1,
      quarantined: 0
    });

    const leaseAfterAmbiguousResponse = await DB.prepare(`
      SELECT id, reservation_state, reservation_held_bytes
        FROM quota_leases WHERE id = ?
    `).bind(grant.grantId).first<{
      id: string;
      reservation_state: string;
      reservation_held_bytes: number;
    }>();
    expect(leaseAfterAmbiguousResponse).toEqual({
      id: grant.grantId,
      reservation_state: "held",
      reservation_held_bytes: 1024
    });

    const dispositionAfterAmbiguousResponse = await DB.prepare(`
      SELECT disposition, inbox_id
        FROM quota_event_dispositions
       WHERE ledger_id = ? AND event_type = 'grant.issued'
       ORDER BY event_id DESC LIMIT 1
    `).bind(ledgerKey).first<{ disposition: string; inbox_id: string | null }>();
    expect(dispositionAfterAmbiguousResponse?.disposition).toBe("applied");
    expect(dispositionAfterAmbiguousResponse?.inbox_id).toBeTruthy();

    const pendingAfterAmbiguousResponse = await grant.stub.getPendingOutboxRaw(10);
    expect(pendingAfterAmbiguousResponse.some(event => event.eventType === "grant.issued")).toBe(true);

    const retry = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: Date.now() + 2_000,
      batchSize: 10
    });
    expect(retry).toMatchObject({
      status: "processed",
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);

    const subscription = await DB.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>();
    expect(subscription).toEqual({ used_bytes: 0, reserved_bytes: 1024 });
  });



  it("replays an applied accounting event after a real DO ACK failure without double accounting", async () => {
    const prefix = "outbox-ack-replay-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;
    let ackAttempts = 0;

    const ackFailNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: ReturnType<typeof env.QUOTA_LEDGER.idFromName>) => {
        const stub = env.QUOTA_LEDGER.get(id);
        return new Proxy(stub, {
          get(target, property) {
            if (property === "markOutboxDelivered") {
              return async (eventId: number, deliveredAtMs: number) => {
                ackAttempts++;
                if (ackAttempts === 3) return false;
                return target.markOutboxDelivered(eventId, deliveredAtMs);
              };
            }
            return Reflect.get(target, property, target);
          }
        });
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const first = await dispatchQuotaLedgerOutbox({
      ...DISPATCH_ENV,
      QUOTA_LEDGER: ackFailNamespace
    }, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });

    expect(ackAttempts).toBe(3);
    expect(first).toMatchObject({
      status: "processed",
      examined: 3,
      acknowledged: 2,
      deferred: 1,
      quarantined: 0
    });

    const pendingAfterAckFailure = await grant.stub.getPendingOutboxRaw(10);
    expect(pendingAfterAckFailure).toHaveLength(1);
    expect(pendingAfterAckFailure[0].eventType).toBe("grant.issued");

    const disposition = await DB.prepare(`
      SELECT disposition, inbox_id
        FROM quota_event_dispositions
       WHERE ledger_id = ? AND event_type = 'grant.issued'
       ORDER BY event_id DESC LIMIT 1
    `).bind(ledgerKey).first<{ disposition: string; inbox_id: string | null }>();
    expect(disposition?.disposition).toBe("applied");
    expect(disposition?.inbox_id).toBeTruthy();

    const leaseCountBeforeReplay = await DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>();
    expect(leaseCountBeforeReplay?.count).toBe(1);

    const retry = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey,
      nowMs: Date.now() + 2_000,
      batchSize: 10
    });
    expect(retry).toMatchObject({
      status: "processed",
      examined: 1,
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);

    const leaseCountAfterReplay = await DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>();
    expect(leaseCountAfterReplay?.count).toBe(1);
    await expect(DB.prepare(
      "SELECT reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ reserved_bytes: number }>()).resolves.toMatchObject({
      reserved_bytes: 1024
    });
  });


  it("settles a partial grant using measured bytes and releases the entire unused reservation", async () => {
    const prefix = "outbox-partial-settlement-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    await expect(grant.stub.settleGrant({
      grantId: grant.grantId,
      reportId: prefix + "-partial-report",
      bytesUp: 50,
      bytesDown: 75,
      observedAtMs: NOW + 4
    })).resolves.toMatchObject({ ok: true });

    const result = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey: `subscription:${subscriptionId}`,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });
    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 4,
      deferred: 0,
      quarantined: 0
    });

    const lease = await DB.prepare(`
      SELECT reporting_state, reservation_state, granted_bytes,
             consumed_reported_bytes, reservation_held_bytes
        FROM quota_leases WHERE id = ?
    `).bind(grant.grantId).first<Record<string, unknown>>();
    expect(lease).toMatchObject({
      reporting_state: "finalized",
      reservation_state: "released",
      granted_bytes: 1024,
      consumed_reported_bytes: 125,
      reservation_held_bytes: 0
    });

    const subscription = await DB.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>();
    expect(subscription).toEqual({ used_bytes: 125, reserved_bytes: 0 });

    const settlement = await DB.prepare(
      "SELECT bytes_up, bytes_down, reported_bytes FROM quota_grant_settlements WHERE grant_id = ?"
    ).bind(grant.grantId).first<Record<string, unknown>>();
    expect(settlement).toMatchObject({
      bytes_up: 50,
      bytes_down: 75,
      reported_bytes: 125
    });

    const release = await DB.prepare(`
      SELECT released_bytes FROM quota_reservation_releases
       WHERE lease_id = ?
    `).bind(grant.grantId).first<{ released_bytes: number }>();
    expect(release?.released_bytes).toBe(899);
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });


  it("keeps a failed ledger isolated while an independent ledger dispatches successfully", async () => {
    const failedPrefix = "outbox-isolated-failure-" + crypto.randomUUID();
    const failedSubscriptionId = failedPrefix + "-missing-registry";
    const failedLedgerKey = `subscription:${failedSubscriptionId}`;
    const orphanStub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(failedLedgerKey));
    await orphanStub.createLedger(failedSubscriptionId, 4096, NOW + 86_400_000);

    const healthyPrefix = "outbox-isolated-healthy-" + crypto.randomUUID();
    const healthySubscriptionId = await seedActiveSubscription(healthyPrefix);
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId: healthySubscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const [failed, healthy] = await Promise.all([
      dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
        ledgerKey: failedLedgerKey,
        nowMs: Date.now() + 1_000
      }),
      dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
        ledgerKey: `subscription:${healthySubscriptionId}`,
        nowMs: Date.now() + 1_000
      })
    ]);

    expect(failed).toMatchObject({
      status: "unknown_ledger",
      code: "orphan_events_quarantined"
    });
    expect(healthy).toMatchObject({
      status: "processed",
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });

    await expect(orphanStub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    const healthyStub = env.QUOTA_LEDGER.get(
      env.QUOTA_LEDGER.idFromName(`subscription:${healthySubscriptionId}`)
    );
    await expect(healthyStub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_dispositions WHERE ledger_id = ? AND disposition = 'audit_only'"
    ).bind(`subscription:${healthySubscriptionId}`).first<{ count: number }>()).resolves.toMatchObject({
      count: 1
    });
  });


  it("does not advance past an invalid earlier Outbox event to acknowledge later events", async () => {
    const prefix = "outbox-order-barrier-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;
    const orderedNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = env.QUOTA_LEDGER.get(id);
        return {
          getPendingOutboxRaw: async (limit: number) => {
            const events = await stub.getPendingOutboxRaw(limit);
            return events.map((event, index) => index === 0
              ? { ...event, eventType: "forged.earlier.event" }
              : event);
          },
          markOutboxDelivered: (eventId: number, nowMs: number) =>
            stub.markOutboxDelivered(eventId, nowMs)
        };
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const result = await dispatchQuotaLedgerOutbox({
      DB,
      QUOTA_LEDGER: orderedNamespace
    }, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });

    expect(result).toMatchObject({
      status: "processed",
      examined: 1,
      acknowledged: 0,
      deferred: 1,
      quarantined: 1
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(3);
    const dispositions = await DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_event_dispositions WHERE ledger_id = ?"
    ).bind(ledgerKey).first<{ count: number }>();
    expect(dispositions?.count).toBe(0);
    const orphan = await DB.prepare(
      "SELECT quarantine_code FROM quota_dispatch_orphan_quarantine WHERE ledger_id = ? AND event_id = 1"
    ).bind(ledgerKey).first<{ quarantine_code: string }>();
    expect(orphan?.quarantine_code).toBe("outbox_identity_mismatch");
  });



  it("quarantines a forged subscription identity without projecting or ACKing its financial event", async () => {
    const prefix = "outbox-forged-subscription-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;
    const forgedNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = env.QUOTA_LEDGER.get(id);
        return {
          getPendingOutboxRaw: async (limit: number) => {
            const events = await stub.getPendingOutboxRaw(limit);
            return events.map(event => {
              if (event.eventType !== "grant.issued") return event;
              const payload = JSON.parse(event.payloadJson) as {
                detail: { subscriptionId: string };
              };
              payload.detail.subscriptionId = "forged-subscription";
              return { ...event, payloadJson: JSON.stringify(payload) };
            });
          },
          markOutboxDelivered: (eventId: number, nowMs: number) =>
            stub.markOutboxDelivered(eventId, nowMs)
        };
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const result = await dispatchQuotaLedgerOutbox({
      DB,
      QUOTA_LEDGER: forgedNamespace
    }, {
      ledgerKey,
      nowMs: Date.now() + 1_000,
      batchSize: 10
    });

    expect(result).toMatchObject({
      status: "processed",
      acknowledged: 2,
      deferred: 1,
      quarantined: 1
    });
    const pending = await grant.stub.getPendingOutboxRaw(10);
    expect(pending.map(event => event.eventType)).toEqual(["grant.issued"]);
    const lease = await DB.prepare(
      "SELECT id FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first();
    expect(lease).toBeNull();
    const orphan = await DB.prepare(
      "SELECT quarantine_code, claimed_subscription_id FROM quota_dispatch_orphan_quarantine WHERE ledger_id = ? AND event_id = 3"
    ).bind(ledgerKey).first<{ quarantine_code: string; claimed_subscription_id: string }>();
    expect(orphan).toMatchObject({
      quarantine_code: "outbox_identity_mismatch",
      claimed_subscription_id: "forged-subscription"
    });
  });


  it("uses a canonical payload hash when JSON object keys arrive in a different order", async () => {
    const prefix = "outbox-canonical-hash-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const ledgerKey = `subscription:${subscriptionId}`;
    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    const [originalEvent] = await stub.getPendingOutboxRaw(10);
    expect(originalEvent).toBeDefined();

    const reorderedEvent = {
      ...originalEvent,
      payloadJson: JSON.stringify(reverseJsonObjectKeys(JSON.parse(originalEvent.payloadJson)))
    };
    expect(reorderedEvent.payloadJson).not.toBe(originalEvent.payloadJson);
    const originalHash = await outboxPayloadHash(originalEvent);
    const reorderedHash = await outboxPayloadHash(reorderedEvent);
    expect(reorderedHash).toBe(originalHash);

    const reorderedNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: DurableObjectId) => {
        const eventStub = env.QUOTA_LEDGER.get(id);
        return {
          getPendingOutboxRaw: async (limit: number) => {
            const events = await eventStub.getPendingOutboxRaw(limit);
            return events.map(event => event.eventId === originalEvent.eventId
              ? { ...event, payloadJson: reorderedEvent.payloadJson }
              : event);
          },
          markOutboxDelivered: (eventId: number, nowMs: number) =>
            eventStub.markOutboxDelivered(eventId, nowMs)
        };
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const result = await dispatchQuotaLedgerOutbox({
      DB,
      QUOTA_LEDGER: reorderedNamespace
    }, {
      ledgerKey,
      nowMs: NOW + 2
    });
    expect(result).toMatchObject({
      status: "processed",
      examined: 1,
      acknowledged: 1,
      deferred: 0,
      quarantined: 0
    });

    const disposition = await DB.prepare(`
      SELECT payload_hash, disposition
        FROM quota_event_dispositions
       WHERE ledger_id = ? AND event_id = ?
    `).bind(ledgerKey, originalEvent.eventId).first<{
      payload_hash: string;
      disposition: string;
    }>();
    expect(disposition).toEqual({
      payload_hash: originalHash,
      disposition: "audit_only"
    });
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
  });



  it("appends distinct payload conflict evidence without overwriting earlier evidence", async () => {
    const prefix = "outbox-conflict-append-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    const first = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
    });
    expect(first).toMatchObject({
      status: "processed", examined: 2, acknowledged: 2, deferred: 0
    });

    const [originalEvent] = await grant.stub.getPendingOutboxRaw(10);
    expect(originalEvent?.eventType).toBe("grant.issued");
    const originalHash = await outboxPayloadHash(originalEvent);
    await seedReceivedDisposition(
      ledgerKey, subscriptionId, originalEvent, originalHash
    );

    const dispatchVariant = async (occurredAtDelta: number) => {
      const alteredNamespace = {
        idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
        get: (id: DurableObjectId) => {
          const eventStub = env.QUOTA_LEDGER.get(id);
          return {
            getPendingOutboxRaw: async (limit: number) => {
              const events = await eventStub.getPendingOutboxRaw(limit);
              return events.map(event => {
                if (event.eventId !== originalEvent.eventId) return event;
                const payload = JSON.parse(event.payloadJson) as {
                  detail: { occurredAtMs: number };
                };
                payload.detail.occurredAtMs += occurredAtDelta;
                return { ...event, payloadJson: JSON.stringify(payload) };
              });
            },
            markOutboxDelivered: (eventId: number, nowMs: number) =>
              eventStub.markOutboxDelivered(eventId, nowMs)
          };
        }
      } as unknown as typeof env.QUOTA_LEDGER;
      return dispatchQuotaLedgerOutbox({
        DB, QUOTA_LEDGER: alteredNamespace
      }, {
        ledgerKey, nowMs: Date.now() + 2_000 + occurredAtDelta
      });
    };

    const firstConflict = await dispatchVariant(1);
    expect(firstConflict).toMatchObject({
      status: "processed", examined: 1, acknowledged: 0,
      deferred: 1, quarantined: 1
    });
    const firstEvidence = await DB.prepare(`
      SELECT conflicting_payload_hash, conflicting_payload_json
        FROM quota_event_conflicts
       WHERE ledger_id = ? AND event_id = ?
    `).bind(ledgerKey, originalEvent.eventId).all<{
      conflicting_payload_hash: string;
      conflicting_payload_json: string;
    }>();
    expect(firstEvidence.results).toHaveLength(1);

    const secondConflict = await dispatchVariant(2);
    expect(secondConflict).toMatchObject({
      status: "processed", examined: 1, acknowledged: 0,
      deferred: 1, quarantined: 1
    });

    const evidence = await DB.prepare(`
      SELECT original_payload_hash, conflicting_payload_hash,
             conflicting_payload_json, conflict_code
        FROM quota_event_conflicts
       WHERE ledger_id = ? AND event_id = ?
       ORDER BY conflicting_payload_hash
    `).bind(ledgerKey, originalEvent.eventId).all<{
      original_payload_hash: string;
      conflicting_payload_hash: string;
      conflicting_payload_json: string;
      conflict_code: string;
    }>();
    expect(evidence.results).toHaveLength(2);
    expect(new Set(evidence.results.map(row => row.conflicting_payload_hash)).size).toBe(2);
    for (const row of evidence.results) {
      expect(row.original_payload_hash).toBe(originalHash);
      expect(row.conflict_code).toBe("payload_hash_mismatch");
    }
    expect(new Set(evidence.results.map(row => row.conflicting_payload_json)).size).toBe(2);
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
  });

  it("deduplicates repeated identical payload conflict evidence", async () => {
    const prefix = "outbox-conflict-dedupe-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    const first = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
    });
    expect(first).toMatchObject({
      status: "processed", examined: 2, acknowledged: 2, deferred: 0
    });

    const [originalEvent] = await grant.stub.getPendingOutboxRaw(10);
    expect(originalEvent?.eventType).toBe("grant.issued");
    const originalHash = await outboxPayloadHash(originalEvent);
    await seedReceivedDisposition(
      ledgerKey, subscriptionId, originalEvent, originalHash
    );

    const dispatchSameConflict = async () => {
      const alteredNamespace = {
        idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
        get: (id: DurableObjectId) => {
          const eventStub = env.QUOTA_LEDGER.get(id);
          return {
            getPendingOutboxRaw: async (limit: number) => {
              const events = await eventStub.getPendingOutboxRaw(limit);
              return events.map(event => {
                if (event.eventId !== originalEvent.eventId) return event;
                const payload = JSON.parse(event.payloadJson) as {
                  detail: { occurredAtMs: number };
                };
                payload.detail.occurredAtMs += 1;
                return { ...event, payloadJson: JSON.stringify(payload) };
              });
            },
            markOutboxDelivered: (eventId: number, nowMs: number) =>
              eventStub.markOutboxDelivered(eventId, nowMs)
          };
        }
      } as unknown as typeof env.QUOTA_LEDGER;
      return dispatchQuotaLedgerOutbox({
        DB, QUOTA_LEDGER: alteredNamespace
      }, {
        ledgerKey, nowMs: Date.now() + 2_000
      });
    };

    const firstConflict = await dispatchSameConflict();
    expect(firstConflict).toMatchObject({
      status: "processed", examined: 1, acknowledged: 0,
      deferred: 1, quarantined: 1
    });
    const replayedConflict = await dispatchSameConflict();
    expect(replayedConflict).toMatchObject({
      status: "processed", examined: 1, acknowledged: 0,
      deferred: 1, quarantined: 1
    });

    const evidence = await DB.prepare(`
      SELECT original_payload_hash, conflicting_payload_hash,
             conflicting_payload_json, conflict_code
        FROM quota_event_conflicts
       WHERE ledger_id = ? AND event_id = ?
    `).bind(ledgerKey, originalEvent.eventId).all<{
      original_payload_hash: string;
      conflicting_payload_hash: string;
      conflicting_payload_json: string;
      conflict_code: string;
    }>();
    expect(evidence.results).toHaveLength(1);
    expect(evidence.results[0]).toMatchObject({
      original_payload_hash: originalHash,
      conflict_code: "payload_hash_mismatch"
    });
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
  });

  it("rejects conflict evidence with forged event, subscription, or idempotency identity", async () => {
    const prefix = "outbox-conflict-identity-guard-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const otherSubscriptionId = await seedActiveSubscription(prefix + "-other");
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
    });
    const [originalEvent] = await grant.stub.getPendingOutboxRaw(10);
    expect(originalEvent?.eventType).toBe("grant.issued");
    const originalHash = await outboxPayloadHash(originalEvent);
    await seedReceivedDisposition(ledgerKey, subscriptionId, originalEvent, originalHash);

    const alteredNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: DurableObjectId) => {
        const eventStub = env.QUOTA_LEDGER.get(id);
        return {
          getPendingOutboxRaw: async (limit: number) => {
            const events = await eventStub.getPendingOutboxRaw(limit);
            return events.map(event => {
              if (event.eventId !== originalEvent.eventId) return event;
              const payload = JSON.parse(event.payloadJson) as {
                detail: { occurredAtMs: number };
              };
              payload.detail.occurredAtMs += 1;
              return { ...event, payloadJson: JSON.stringify(payload) };
            });
          },
          markOutboxDelivered: (eventId: number, nowMs: number) =>
            eventStub.markOutboxDelivered(eventId, nowMs)
        };
      }
    } as unknown as typeof env.QUOTA_LEDGER;
    await dispatchQuotaLedgerOutbox({ DB, QUOTA_LEDGER: alteredNamespace }, {
      ledgerKey, nowMs: Date.now() + 2_000
    });

    const evidence = await DB.prepare(`
      SELECT * FROM quota_event_conflicts WHERE ledger_id = ? AND event_id = ?    `).bind(ledgerKey, originalEvent.eventId).first<Record<string, unknown>>();
    expect(evidence).toBeTruthy();

    const attemptForgedInsert = async (
      conflictingEventType: string | null,
      conflictingSubscriptionId: string,
      conflictingIdempotencyKey: string
    ) => {
      let rejected = false;
      try {
        await DB.prepare(`
          INSERT INTO quota_event_conflicts (
            id, ledger_id, event_id, original_inbox_id,
            conflicting_idempotency_key, original_payload_hash,
            conflicting_payload_hash, conflict_code, conflicting_payload_json,
            observed_at, conflicting_event_type, conflicting_subscription_id
          )
          SELECT ?, ledger_id, event_id, original_inbox_id,
                 ?, original_payload_hash, ?, conflict_code,
                 conflicting_payload_json, observed_at, ?, ?
            FROM quota_event_conflicts
           WHERE ledger_id = ? AND event_id = ?
           LIMIT 1
        `).bind(
          crypto.randomUUID(),
          conflictingIdempotencyKey,
          await outboxPayloadHash({ ...originalEvent, payloadJson: originalEvent.payloadJson + " " }),
          conflictingEventType,
          conflictingSubscriptionId,
          ledgerKey,
          originalEvent.eventId
        ).run();
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
    };

    await attemptForgedInsert(
      null, subscriptionId,
      `quota-ledger:${ledgerKey}:event:${originalEvent.eventId}`
    );
    await attemptForgedInsert(
      "grant.issued", otherSubscriptionId,
      `quota-ledger:${ledgerKey}:event:${originalEvent.eventId}`
    );
    await attemptForgedInsert(
      "grant.issued", subscriptionId, "forged-idempotency-key"
    );

    const count = await DB.prepare(`
      SELECT COUNT(*) AS count FROM quota_event_conflicts
       WHERE ledger_id = ? AND event_id = ?
    `).bind(ledgerKey, originalEvent.eventId).first<{ count: number }>();
    expect(count?.count).toBe(1);
    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
  });


  it("quarantines legacy, malformed, unknown-type, and forged DO-identity events without ACKing", async () => {
    const cases = [
      { name: "legacy", expectedCode: "legacy_outbox_snapshot_requires_reconciliation" },
      { name: "malformed", expectedCode: "outbox_payload_invalid" },
      { name: "unknown-type", expectedCode: "unknown_outbox_event_type" },
      { name: "forged-do", expectedCode: "outbox_identity_mismatch" }
    ] as const;

    for (const testCase of cases) {
      const prefix = "outbox-quarantine-" + testCase.name + "-" + crypto.randomUUID();
      const subscriptionId = await seedActiveSubscription(prefix);
      const grant = await createIssuedGrant(subscriptionId, prefix);
      const ledgerKey = `subscription:${subscriptionId}`;

      const audit = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
        ledgerKey, nowMs: Date.now() + 1_000, batchSize: 2
      });
      expect(audit).toMatchObject({
        status: "processed", examined: 2, acknowledged: 2, deferred: 0
      });

      const rewrite = (event: QuotaOutboxRawEvent): QuotaOutboxRawEvent => {
        if (event.eventType !== "grant.issued") return event;
        if (testCase.name === "malformed") {
          return { ...event, payloadJson: "{" };
        }

        const payload = JSON.parse(event.payloadJson) as {
          schemaVersion: number;
          revision: number;
          detail: { eventId: string; eventType: string; grantId: string | null };
        };
        if (testCase.name === "legacy") {
          payload.schemaVersion = 1;
          payload.detail.eventId =
            `${env.QUOTA_LEDGER.idFromName(ledgerKey).toString()}:quota-ledger:${payload.revision}`;
          return { ...event, payloadJson: JSON.stringify(payload) };
        }
        if (testCase.name === "unknown-type") {
          const unknownType = "ledger.unknown";
          payload.detail.eventType = unknownType;
          payload.detail.eventId =
            `${env.QUOTA_LEDGER.idFromName(ledgerKey).toString()}:quota-ledger:${payload.revision}:ledger:${encodeURIComponent(subscriptionId)}`;
          return {
            ...event,
            eventType: unknownType,
            payloadJson: JSON.stringify(payload)
          };
        }
        payload.detail.eventId =
          `forged-do-id:quota-ledger:${payload.revision}:grant:${encodeURIComponent(grant.grantId)}`;
        return { ...event, payloadJson: JSON.stringify(payload) };
      };

      const alteredNamespace = {
        idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
        get: (id: DurableObjectId) => {
          const eventStub = env.QUOTA_LEDGER.get(id);
          return {
            getPendingOutboxRaw: async (limit: number) =>
              (await eventStub.getPendingOutboxRaw(limit)).map(rewrite),
            markOutboxDelivered: (eventId: number, nowMs: number) =>
              eventStub.markOutboxDelivered(eventId, nowMs)
          };
        }
      } as unknown as typeof env.QUOTA_LEDGER;

      const result = await dispatchQuotaLedgerOutbox({
        DB, QUOTA_LEDGER: alteredNamespace
      }, {
        ledgerKey, nowMs: Date.now() + 2_000
      });
      expect(result).toMatchObject({
        status: "processed", examined: 1, acknowledged: 0,
        deferred: 1, quarantined: 1
      });

      if (testCase.name === "unknown-type") {
        await expect(DB.prepare(`
          SELECT event_type, disposition
            FROM quota_event_dispositions
           WHERE ledger_id = ? AND event_id = 3
        `).bind(ledgerKey).first<{ event_type: string; disposition: string }>())
          .resolves.toMatchObject({
            event_type: "ledger.unknown",
            disposition: "quarantined"
          });
      } else {
        await expect(DB.prepare(`
          SELECT quarantine_code
            FROM quota_dispatch_orphan_quarantine
           WHERE ledger_id = ? AND event_id = 3
        `).bind(ledgerKey).first<{ quarantine_code: string }>())
          .resolves.toMatchObject({ quarantine_code: testCase.expectedCode });
      }

      await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
      await expect(DB.prepare(
        "SELECT COUNT(*) AS count FROM quota_leases WHERE id = ?"
      ).bind(grant.grantId).first<{ count: number }>())
        .resolves.toMatchObject({ count: 0 });
    }
  });


  it("blocks forged registry subscription mappings before dispatch and preserves the immutable registry identity", async () => {
    const prefix = "outbox-forged-registry-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const forgedSubscriptionId = await seedActiveSubscription(prefix + "-forged");
    const provisioned = await provisionQuotaLedger(PROVISION_ENV, {
      subscriptionId,
      nowMs: NOW + 1
    });
    expect(provisioned.status).toBe("provisioned");

    const ledgerKey = `subscription:${subscriptionId}`;
    const registryBefore = await DB.prepare(`
      SELECT subscription_id, ledger_key, lifecycle_state
        FROM quota_ledger_registry
       WHERE ledger_key = ?
    `).bind(ledgerKey).first<{
      subscription_id: string;
      ledger_key: string;
      lifecycle_state: string;
    }>();
    expect(registryBefore).toMatchObject({
      subscription_id: subscriptionId,
      ledger_key: ledgerKey,
      lifecycle_state: "active"
    });

    await expect(DB.prepare(`
      UPDATE quota_ledger_registry
         SET subscription_id = ?, ledger_key = ?
       WHERE ledger_key = ?
    `).bind(
      forgedSubscriptionId,
      `subscription:${forgedSubscriptionId}`,
      ledgerKey
    ).run()).rejects.toThrow();

    const stub = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(ledgerKey));
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);

    // Simulate a corrupted registry read at the dispatcher boundary without
    // mutating the real D1 row. The dispatcher must fail closed before claim,
    // disposition, quarantine, or DO ACK side effects.
    const forgedRegistryDb = {
      prepare(query: string) {
        if (query.includes("FROM quota_ledger_registry")) {
          return {
            bind: (..._values: unknown[]) => ({
              first: async () => ({
                subscription_id: forgedSubscriptionId,
                ledger_key: ledgerKey,
                lifecycle_state: "active"
              })
            })
          };
        }
        return DB.prepare(query);
      }
    } as unknown as D1Database;

    const result = await dispatchQuotaLedgerOutbox({
      DB: forgedRegistryDb,
      QUOTA_LEDGER: env.QUOTA_LEDGER
    }, {
      ledgerKey,
      nowMs: NOW + 2
    });
    expect(result).toMatchObject({
      status: "blocked",
      ledgerKey,
      code: "registry_identity_mismatch"
    });

    await expect(DB.prepare(`
      SELECT subscription_id, ledger_key
        FROM quota_ledger_registry
       WHERE ledger_key = ?
    `).bind(ledgerKey).first<{
      subscription_id: string;
      ledger_key: string;
    }>()).resolves.toEqual({
      subscription_id: subscriptionId,
      ledger_key: ledgerKey
    });
    await expect(stub.getPendingOutboxRaw(10)).resolves.toHaveLength(1);
    await expect(DB.prepare(`
      SELECT COUNT(*) AS count
        FROM quota_ledger_dispatch_claims
       WHERE ledger_id = ?
    `).bind(ledgerKey).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
    await expect(DB.prepare(`
      SELECT COUNT(*) AS count
        FROM quota_event_dispositions
       WHERE ledger_id = ?
    `).bind(ledgerKey).first<{ count: number }>()).resolves.toMatchObject({ count: 0 });
  });

  it("replays an applied settlement when the claim expires during a delayed DO ACK", async () => {
    const prefix = "outbox-expired-claim-ack-" + crypto.randomUUID();
    const subscriptionId = await seedActiveSubscription(prefix);
    const grant = await createIssuedGrant(subscriptionId, prefix);
    const ledgerKey = `subscription:${subscriptionId}`;

    const initialized = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
      ledgerKey, nowMs: Date.now() + 1_000
    });
    expect(initialized).toMatchObject({ status: "processed", deferred: 0 });

    await expect(grant.stub.settleGrant({
      grantId: grant.grantId,
      reportId: prefix + "-report",
      bytesUp: 100,
      bytesDown: 200,
      observedAtMs: NOW + 4
    })).resolves.toMatchObject({ ok: true });

    let enteredAck!: () => void;
    const ackEntered = new Promise<void>(resolve => { enteredAck = resolve; });
    let releaseAck!: () => void;
    const ackGate = new Promise<void>(resolve => { releaseAck = resolve; });
    const delayedNamespace = {
      idFromName: (name: string) => env.QUOTA_LEDGER.idFromName(name),
      get: (id: ReturnType<typeof env.QUOTA_LEDGER.idFromName>) => {
        const stub = env.QUOTA_LEDGER.get(id);
        return new Proxy(stub, {
          get(target, property) {
            if (property === "markOutboxDelivered") {
              return async (eventId: number, deliveredAtMs: number) => {
                enteredAck();
                await ackGate;
                return target.markOutboxDelivered(eventId, deliveredAtMs);
              };
            }
            return Reflect.get(target, property, target);
          }
        });
      }
    } as unknown as typeof env.QUOTA_LEDGER;

    const firstNowMs = Date.now() + 1_000;
    const firstDispatch = dispatchQuotaLedgerOutbox({
      DB, QUOTA_LEDGER: delayedNamespace
    }, {
      ledgerKey, nowMs: firstNowMs, batchSize: 1, claimTtlMs: 1_000
    });

    try {
      await ackEntered;
      await expect(DB.prepare(
        "SELECT COUNT(*) AS count FROM quota_grant_settlements WHERE grant_id = ?"
      ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 1 });

      const takeover = await dispatchQuotaLedgerOutbox(DISPATCH_ENV, {
        ledgerKey, nowMs: firstNowMs + 2_000, batchSize: 1, claimTtlMs: 1_000
      });
      expect(takeover).toMatchObject({
        status: "processed", acknowledged: 1, deferred: 0, quarantined: 0
      });
    } finally {
      releaseAck();
    }

    const original = await firstDispatch;
    expect(original).toMatchObject({ status: "processed", deferred: 1, quarantined: 0 });

    await expect(grant.stub.getPendingOutboxRaw(10)).resolves.toHaveLength(0);
    await expect(DB.prepare(
      "SELECT COUNT(*) AS count FROM quota_grant_settlements WHERE grant_id = ?"
    ).bind(grant.grantId).first<{ count: number }>()).resolves.toMatchObject({ count: 1 });
    await expect(DB.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id = ?"
    ).bind(subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>()).resolves.toEqual({
      used_bytes: 300, reserved_bytes: 0
    });
  });


});