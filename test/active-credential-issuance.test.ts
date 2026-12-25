import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { buildVlessCredentialConfig } from "../src/services/vless-credential-issuance";
import {
  issueVlessCredential,
  issueNonCommerceVlessCredential,
  type CredentialIssuanceEnv,
  type CredentialIssuanceLease,
  type IssueVlessCredentialInput
} from "../src/services/active-credential-issuance";
import {
  resolveActiveCredentialForCustomerSubscription,
  type CredentialLookupKey
} from "../src/services/active-credential-resolver";
import {
  createCredentialDecryptor,
  type CredentialCryptoKey
} from "../src/services/credential-crypto";

const NOW = 1_800_000_000_000;
const LOOKUP_KEY: CredentialLookupKey = {
  version: 7,
  secret: "viran-test-credential-lookup-secret-material-32-bytes",
  status: "active"
};
const ENCRYPTION_KEY: CredentialCryptoKey = {
  version: 1,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};
const ISSUANCE_ENV: CredentialIssuanceEnv = {
  DB: env.PRODUCTION_MIGRATION_DB,
  lookupKeys: [LOOKUP_KEY],
  encryptionKeys: [ENCRYPTION_KEY]
};

interface Fixture {
  userId: string;
  subscriptionId: string;
  accountId: string;
  workerId: string;
  assignmentId: string;
  orderId: string;
  orderItemId: string;
}

async function seedIssuanceFixture(prefix: string): Promise<Fixture> {
  const db = env.PRODUCTION_MIGRATION_DB;
  const ids = {
    userId: prefix + "-user",
    productId: prefix + "-product",
    productVersionId: prefix + "-product-version",
    orderId: prefix + "-order",
    orderItemId: prefix + "-order-item",
    subscriptionId: prefix + "-subscription",
    accountId: prefix + "-account",
    workerId: prefix + "-worker",
    assignmentId: prefix + "-assignment"
  };

  await db.batch([
    db.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)").bind(ids.userId, NOW, NOW),
    db.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Issuance test', 'active', ?, ?)").bind(ids.productId, prefix + "-code", NOW, NOW),
    db.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 20000, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(ids.productVersionId, ids.productId, NOW),
    db.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(ids.orderId, prefix + "-order-number", ids.userId, prefix + "-order-key", NOW),
    db.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Issuance test', 20000, 86400, 1000, 'IRR', 1, 1000, ?)").bind(ids.orderItemId, ids.orderId, ids.userId, ids.productId, ids.productVersionId, NOW),
    db.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 20000, 0, 0, ?, ?, ?, ?, ?)").bind(ids.subscriptionId, ids.userId, ids.orderItemId, NOW, NOW + 86_400_000, NOW, NOW, NOW),
    db.prepare("INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, created_at, updated_at) VALUES (?, ?, ?, 'active', 'test-account-ciphertext', 1, ?, ?)").bind(ids.accountId, prefix + "-account-label", prefix + "-cf-account", NOW, NOW),
    db.prepare("INSERT INTO workers (id, account_id, worker_name, service_url, status, protocol_capabilities_json, vless_endpoint_metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'https://edge.example.test', 'active', '{\"protocols\":[\"vless\"]}', ?, ?, ?)").bind(ids.workerId, ids.accountId, prefix + "-worker-name", '{"schemaVersion":1,"protocol":"vless","transport":"ws","publicBaseUrl":"https://edge.example.test","webSocketPath":"/ws","endpointRevision":"test-revision-1"}', NOW, NOW),
    db.prepare("INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)").bind(ids.assignmentId, ids.subscriptionId, ids.workerId, ids.accountId, prefix + "-assignment-key", NOW, NOW)
  ]);

  return {
    userId: ids.userId,
    subscriptionId: ids.subscriptionId,
    accountId: ids.accountId,
    workerId: ids.workerId,
    assignmentId: ids.assignmentId,
    orderId: ids.orderId,
    orderItemId: ids.orderItemId
  };
}

async function seedCommerceJobLease(
  fixture: Fixture,
  prefix: string,
  lockToken = "lease-token-" + crypto.randomUUID(),
  lockedUntil = NOW + 60_000
): Promise<CredentialIssuanceLease> {
  const db = env.PRODUCTION_MIGRATION_DB;
  const eventId = prefix + "-outbox";
  const jobId = prefix + "-job";
  await db.batch([
    db.prepare(`
      INSERT INTO outbox_events (
        id, event_type, aggregate_type, aggregate_id, idempotency_key,
        payload_json, status, attempt_count, available_at, created_at
      ) VALUES (?, 'subscription.provision.requested', 'order', ?, ?, '{}',
                'pending', 0, ?, ?)
    `).bind(eventId, fixture.orderId, prefix + "-event-key", NOW, NOW),
    db.prepare(`
      INSERT INTO commerce_provisioning_jobs (
        id, order_id, order_item_id, subscription_id, outbox_event_id,
        idempotency_key, status, attempt_count, available_at, locked_until,
        lock_token, claimed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'processing', 1, ?, ?, ?, ?, ?, ?)
    `).bind(
      jobId, fixture.orderId, fixture.orderItemId, fixture.subscriptionId,
      eventId, prefix + "-job-key", NOW, lockedUntil, lockToken, NOW, NOW, NOW
    )
  ]);
  return { jobId, lockToken };
}

function request(
  fixture: Fixture,
  overrides: Partial<IssueVlessCredentialInput> = {}
): IssueVlessCredentialInput {
  const vlessUserId = overrides.vlessUserId ?? crypto.randomUUID();
  return {
    subscriptionId: fixture.subscriptionId,
    assignmentId: fixture.assignmentId,
    workerId: fixture.workerId,
    vlessUserId,
    configText: `vless://${vlessUserId}@edge.example.test:443?security=tls&type=ws&path=%2Fws#VIRAN`,
    idempotencyKey: "issue-key-" + crypto.randomUUID(),
    requestedAt: NOW + 1,
    ...overrides
  };
}

async function credentialRows(subscriptionId: string) {
  return env.PRODUCTION_MIGRATION_DB.prepare(`
    SELECT id, status, assignment_id, worker_id, credential_version,
           credential_ciphertext, credential_key_version,
           issuance_idempotency_key, issuance_request_fingerprint,
           issuance_fingerprint_key_version, rotated_from_credential_id
      FROM subscription_credentials
     WHERE subscription_id = ?
     ORDER BY credential_version
  `).bind(subscriptionId).all<Record<string, unknown>>();
}

describe("idempotent VLESS credential issuance", () => {
  it("requires a live database-verified commerce lease for new issuance", async () => {
    const fixture = await seedIssuanceFixture("issue-commerce-lease-" + crypto.randomUUID());
    const lease = await seedCommerceJobLease(fixture, "lease-valid-" + crypto.randomUUID());
    const result = await issueVlessCredential(ISSUANCE_ENV, request(fixture), lease);
    expect(result).toMatchObject({
      status: "issued",
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId
    });
  });

  it("rejects an expired commerce lease without writing a credential", async () => {
    const fixture = await seedIssuanceFixture("issue-commerce-expired-" + crypto.randomUUID());
    const lease = await seedCommerceJobLease(
      fixture, "lease-expired-" + crypto.randomUUID(), undefined, 1
    );
    const result = await issueVlessCredential(ISSUANCE_ENV, request(fixture), lease);
    expect(result).toEqual({ status: "rejected", code: "lease_lost" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(0);
  });

  it("rejects a stale token after a job lease is reclaimed", async () => {
    const fixture = await seedIssuanceFixture("issue-commerce-reclaimed-" + crypto.randomUUID());
    const oldLease = await seedCommerceJobLease(
      fixture, "lease-reclaimed-" + crypto.randomUUID(), "old-lock-token-123456", 1
    );
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE commerce_provisioning_jobs
         SET attempt_count = attempt_count + 1,
             lock_token = ?,
             locked_until = ?,
             claimed_at = ?,
             updated_at = ?
       WHERE id = ?
    `).bind(
      "new-lock-token-123456", NOW + 90_000, NOW + 1, NOW + 1, oldLease.jobId
    ).run();
    const result = await issueVlessCredential(ISSUANCE_ENV, request(fixture), oldLease);
    expect(result).toEqual({ status: "rejected", code: "lease_lost" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(0);
  });

  it("rolls back earlier credential writes if the lease disappears mid-batch", async () => {
    const fixture = await seedIssuanceFixture("issue-commerce-midbatch-" + crypto.randomUUID());
    const lease = await seedCommerceJobLease(fixture, "lease-midbatch-" + crypto.randomUUID());
    const input = request(fixture);
    const triggerName = "test_expire_lease_" + crypto.randomUUID().replace(/-/g, "");
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      CREATE TRIGGER ${triggerName}
      AFTER INSERT ON subscription_credentials
      WHEN NEW.issuance_idempotency_key = '${input.idempotencyKey}'
      BEGIN
        UPDATE commerce_provisioning_jobs
           SET status = 'retry',
               locked_until = NULL,
               lock_token = NULL,
               claimed_at = NULL,
               available_at = ${NOW + 2},
               updated_at = ${NOW + 2}
         WHERE id = '${lease.jobId}';
      END
    `).run();

    const result = await issueVlessCredential(ISSUANCE_ENV, input, lease);
    await env.PRODUCTION_MIGRATION_DB.prepare(`DROP TRIGGER ${triggerName}`).run();

    expect(result).toEqual({ status: "rejected", code: "issuance_conflict" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(0);
    const job = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT status, lock_token FROM commerce_provisioning_jobs WHERE id = ?"
    ).bind(lease.jobId).first<{ status: string; lock_token: string | null }>();
    expect(job).toMatchObject({ status: "processing", lock_token: lease.lockToken });
  });

  it("blocks the non-commerce issuer from bypassing a commerce job lease", async () => {
    const fixture = await seedIssuanceFixture("issue-commerce-bypass-" + crypto.randomUUID());
    await seedCommerceJobLease(fixture, "lease-bypass-" + crypto.randomUUID());
    const result = await issueNonCommerceVlessCredential(ISSUANCE_ENV, request(fixture));
    expect(result).toEqual({ status: "rejected", code: "lease_lost" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(0);
  });

  it("integrates the config builder with the D1 issuer and ownership resolver", async () => {
    const fixture = await seedIssuanceFixture("builder-issuer-" + crypto.randomUUID());
    const endpointMetadataJson = JSON.stringify({
      schemaVersion: 1,
      protocol: "vless",
      transport: "ws",
      publicBaseUrl: "https://edge.example.test",
      webSocketPath: "/ws",
      endpointRevision: "test-revision-1"
    });
    const built = buildVlessCredentialConfig({
      serviceUrl: "https://edge.example.test",
      endpointMetadataJson,
      displayName: "Customer One"
    });
    const input = request(fixture, {
      vlessUserId: built.credentialUserId,
      configText: built.configText
    });

    const issued = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);
    expect(issued).toMatchObject({
      status: "issued",
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId
    });

    const resolved = await resolveActiveCredentialForCustomerSubscription({
      DB: env.PRODUCTION_MIGRATION_DB,
      lookupKeys: [LOOKUP_KEY],
      decryptCredential: createCredentialDecryptor([ENCRYPTION_KEY])
    }, {
      subscriptionId: fixture.subscriptionId,
      customerUserId: fixture.userId,
      now: NOW + 2
    });
    expect(resolved).toMatchObject({
      status: "active",
      credentialId: issued.status === "issued" ? issued.credentialId : "",
      configText: built.configText,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId
    });
    expect(built.endpointRevision).toBe("test-revision-1");
    expect(built.configText).toContain("#Customer%20One");
    expect(built.configText).not.toContain("cloudflare_account");
  });

  it("encrypts config and atomically persists the credential and lookup digest", async () => {
    const fixture = await seedIssuanceFixture("issue-success-" + crypto.randomUUID());
    const input = request(fixture);
    const result = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);

    expect(result).toMatchObject({
      status: "issued",
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      credentialVersion: 1,
      rotatedFromCredentialId: null
    });

    const rows = await credentialRows(fixture.subscriptionId);
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0].credential_ciphertext).not.toBe(input.configText);
    expect(rows.results[0].issuance_idempotency_key).toBe(input.idempotencyKey);

    const lookup = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT credential_id, key_version, lookup_hash FROM subscription_credential_lookup_hashes WHERE credential_id = ?"
    ).bind(result.status === "issued" ? result.credentialId : "").first<{
      credential_id: string; key_version: number; lookup_hash: string;
    }>();
    expect(lookup?.credential_id).toBe(result.status === "issued" ? result.credentialId : null);
    expect(lookup?.key_version).toBe(LOOKUP_KEY.version);
    expect(lookup?.lookup_hash).toMatch(/^[0-9a-f]{64}$/);

    const resolved = await resolveActiveCredentialForCustomerSubscription({
      DB: env.PRODUCTION_MIGRATION_DB,
      lookupKeys: [LOOKUP_KEY],
      decryptCredential: createCredentialDecryptor([ENCRYPTION_KEY])
    }, {
      subscriptionId: fixture.subscriptionId,
      customerUserId: fixture.userId,
      now: NOW + 2
    });
    expect(resolved).toMatchObject({
      status: "active",
      credentialId: result.status === "issued" ? result.credentialId : "",
      configText: input.configText,
      assignmentId: fixture.assignmentId
    });
  });

  it("returns the original result for an exact idempotent retry", async () => {
    const fixture = await seedIssuanceFixture("issue-retry-" + crypto.randomUUID());
    const input = request(fixture);
    const first = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);
    const second = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);

    expect(first).toMatchObject({ status: "issued" });
    expect(second).toMatchObject({
      status: "already_issued",
      credentialId: first.status === "issued" ? first.credentialId : "",
      credentialVersion: 1
    });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(1);
  });

  it("rejects reuse of an idempotency key with changed request content", async () => {
    const fixture = await seedIssuanceFixture("issue-conflict-" + crypto.randomUUID());
    const input = request(fixture);
    const first = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);
    const changed = await issueNonCommerceVlessCredential(ISSUANCE_ENV, {
      ...input,
      configText: input.configText + "&altered=1"
    });

    expect(first.status).toBe("issued");
    expect(changed).toEqual({ status: "rejected", code: "idempotency_conflict" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(1);
  });

  it("does not rotate an existing credential for an unchanged assignment", async () => {
    const fixture = await seedIssuanceFixture("issue-same-assignment-" + crypto.randomUUID());
    const input = request(fixture);
    const first = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);
    const retryWithNewIdempotencyKey = await issueNonCommerceVlessCredential(ISSUANCE_ENV, {
      ...input,
      idempotencyKey: "new-key-" + crypto.randomUUID()
    });

    expect(first.status).toBe("issued");
    expect(retryWithNewIdempotencyKey).toMatchObject({
      status: "already_active",
      credentialId: first.status === "issued" ? first.credentialId : ""
    });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(1);
  });

  it("rejects a changed config on the same assignment instead of silently rotating", async () => {
    const fixture = await seedIssuanceFixture("issue-same-assignment-change-" + crypto.randomUUID());
    const input = request(fixture);
    await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);
    const changedUserId = crypto.randomUUID();
    const changed = await issueNonCommerceVlessCredential(ISSUANCE_ENV, {
      ...input,
      idempotencyKey: "new-key-" + crypto.randomUUID(),
      vlessUserId: changedUserId,
      configText: `vless://${changedUserId}@edge.example.test:443?security=tls&type=ws&path=%2Fws#VIRAN`
    });

    expect(changed).toEqual({ status: "rejected", code: "active_credential_conflict" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(1);
  });

  it("rotates the old assignment credential atomically after failover", async () => {
    const fixture = await seedIssuanceFixture("issue-failover-" + crypto.randomUUID());
    const firstInput = request(fixture);
    const first = await issueNonCommerceVlessCredential(ISSUANCE_ENV, firstInput);
    if (first.status !== "issued") throw new Error("expected_initial_credential");

    const nextWorkerId = fixture.workerId + "-next";
    const nextAssignmentId = fixture.assignmentId + "-next";
    await env.PRODUCTION_MIGRATION_DB.batch([
      env.PRODUCTION_MIGRATION_DB.prepare(
        "UPDATE worker_assignments SET status='failed', ended_at=? WHERE id=? AND status='active'"
      ).bind(NOW + 2, fixture.assignmentId),
      env.PRODUCTION_MIGRATION_DB.prepare(
        "INSERT INTO workers (id, account_id, worker_name, service_url, status, protocol_capabilities_json, vless_endpoint_metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'https://edge-next.example.test', 'active', '{\"protocols\":[\"vless\"]}', ?, ?, ?)"
      ).bind(nextWorkerId, fixture.accountId, nextWorkerId, '{"schemaVersion":1,"protocol":"vless","transport":"ws","publicBaseUrl":"https://edge-next.example.test","webSocketPath":"/ws","endpointRevision":"test-revision-2"}', NOW + 2, NOW + 2),
      env.PRODUCTION_MIGRATION_DB.prepare(
        "INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 2, 'active', 'failover', ?, ?, ?)"
      ).bind(nextAssignmentId, fixture.subscriptionId, nextWorkerId, fixture.accountId, nextAssignmentId + "-key", NOW + 2, NOW + 2)
    ]);

    const nextUserId = crypto.randomUUID();
    const nextInput: IssueVlessCredentialInput = {
      subscriptionId: fixture.subscriptionId,
      assignmentId: nextAssignmentId,
      workerId: nextWorkerId,
      vlessUserId: nextUserId,
      configText: `vless://${nextUserId}@edge-next.example.test:443?security=tls&type=ws&path=%2Fws#VIRAN`,
      idempotencyKey: "failover-key-" + crypto.randomUUID(),
      requestedAt: NOW + 3
    };
    const next = await issueNonCommerceVlessCredential(ISSUANCE_ENV, nextInput);
    expect(next).toMatchObject({
      status: "issued",
      assignmentId: nextAssignmentId,
      workerId: nextWorkerId,
      credentialVersion: 2,
      rotatedFromCredentialId: first.credentialId
    });

    const rows = await credentialRows(fixture.subscriptionId);
    expect(rows.results.map(row => row.status)).toEqual(["rotated", "active"]);
    expect(rows.results[1].rotated_from_credential_id).toBe(first.credentialId);
    const lookupCount = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT COUNT(*) AS count FROM subscription_credential_lookup_hashes WHERE credential_id = ?"
    ).bind(first.credentialId).first<{ count: number }>();
    expect(lookupCount?.count).toBe(1);
  });

  it("rejects a config whose host does not match the selected Worker endpoint", async () => {
    const fixture = await seedIssuanceFixture("issue-wrong-host-" + crypto.randomUUID());
    const wrongHostUserId = crypto.randomUUID();
    const input = request(fixture, {
      vlessUserId: wrongHostUserId,
      configText: `vless://${wrongHostUserId}@wrong.example.test:443?security=tls&type=ws`
    });
    const result = await issueNonCommerceVlessCredential(ISSUANCE_ENV, input);

    expect(result).toEqual({ status: "rejected", code: "invalid_vless_config" });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(0);
  });

  it("rejects issuance after subscription expiry", async () => {
    const fixture = await seedIssuanceFixture("issue-expired-" + crypto.randomUUID());
    await env.PRODUCTION_MIGRATION_DB.prepare(
      "UPDATE subscriptions SET expires_at=? WHERE id=?"
    ).bind(NOW + 2, fixture.subscriptionId).run();
    const result = await issueNonCommerceVlessCredential(ISSUANCE_ENV, {
      ...request(fixture),
      requestedAt: NOW + 3
    });

    expect(result).toEqual({
      status: "rejected",
      code: "subscription_or_assignment_inactive"
    });
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(0);
  });

  it("handles concurrent exact retries without creating duplicate credentials", async () => {
    const fixture = await seedIssuanceFixture("issue-concurrent-" + crypto.randomUUID());
    const input = request(fixture);
    const [left, right] = await Promise.all([
      issueNonCommerceVlessCredential(ISSUANCE_ENV, input),
      issueNonCommerceVlessCredential(ISSUANCE_ENV, input)
    ]);

    expect([left.status, right.status].sort()).toEqual(["already_issued", "issued"]);
    expect((await credentialRows(fixture.subscriptionId)).results).toHaveLength(1);
  });
});
