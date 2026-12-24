import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  computeCredentialLookupHash,
  resolveActiveCredentialByVlessUserId,
  resolveActiveCredentialForCustomerSubscription,
  type ActiveCredentialResolverEnv,
  type CredentialLookupKey
} from "../src/services/active-credential-resolver";
import {
  createCredentialDecryptor,
  encryptCredentialPayload,
  type CredentialCryptoKey
} from "../src/services/credential-crypto";

const LOOKUP_KEY: CredentialLookupKey = {
  version: 7,
  secret: "viran-test-credential-lookup-secret-material-32-bytes",
  status: "active"
};

const NOW = 1_800_000_000_000;
const CREDENTIAL_KEY: CredentialCryptoKey = {
  version: 1,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};

type Fixture = {
  userId: string;
  subscriptionId: string;
  credentialId: string;
  assignmentId: string;
  workerId: string;
  vlessUserId: string;
  expiresAt: number;
  configText: string;
};

async function seedCredentialFixture(prefix: string): Promise<Fixture> {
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
    assignmentId: prefix + "-assignment",
    credentialId: prefix + "-credential"
  };
  const vlessUserId = crypto.randomUUID();
  const expiresAt = NOW + 86_400_000;
  const configText = "vless://" + vlessUserId + "@edge.example.test:443?security=tls&type=ws&path=%2Fws#VIRAN";
  const envelope = JSON.stringify({
    schemaVersion: 1,
    credentialUserId: vlessUserId,
    configText
  });
  const lookupHash = await computeCredentialLookupHash(vlessUserId, LOOKUP_KEY.secret);

  await db.batch([
    db.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)").bind(ids.userId, NOW, NOW),
    db.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, 'Credential test', 'active', ?, ?)").bind(ids.productId, prefix + "-code", NOW, NOW),
    db.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, 20000, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(ids.productVersionId, ids.productId, NOW),
    db.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(ids.orderId, prefix + "-order-number", ids.userId, prefix + "-order-key", NOW),
    db.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Credential test', 20000, 86400, 1000, 'IRR', 1, 1000, ?)").bind(ids.orderItemId, ids.orderId, ids.userId, ids.productId, ids.productVersionId, NOW),
    db.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', 20000, 0, 0, ?, ?, ?, ?, ?)").bind(ids.subscriptionId, ids.userId, ids.orderItemId, NOW, expiresAt, NOW, NOW, NOW),
    db.prepare("INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, created_at, updated_at) VALUES (?, ?, ?, 'active', 'test-account-ciphertext', 1, ?, ?)").bind(ids.accountId, prefix + "-account-label", prefix + "-cf-account", NOW, NOW),
    db.prepare("INSERT INTO workers (id, account_id, worker_name, service_url, status, protocol_capabilities_json, vless_endpoint_metadata_json, created_at, updated_at) VALUES (?, ?, ?, 'https://edge.example.test', 'active', '{\"protocols\":[\"vless\"]}', ?, ?, ?)").bind(ids.workerId, ids.accountId, prefix + "-worker-name", '{"schemaVersion":1,"protocol":"vless","transport":"ws","publicBaseUrl":"https://edge.example.test","webSocketPath":"/ws","endpointRevision":"test-revision-1"}', NOW, NOW),
    db.prepare("INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)").bind(ids.assignmentId, ids.subscriptionId, ids.workerId, ids.accountId, prefix + "-assignment-key", NOW, NOW),
    db.prepare("INSERT INTO subscription_credentials (id, subscription_id, credential_type, credential_ciphertext, credential_key_version, credential_version, status, created_at, assignment_id, worker_id, issuance_idempotency_key, issuance_request_fingerprint, issuance_fingerprint_key_version) VALUES (?, ?, 'vless', ?, 1, 1, 'active', ?, ?, ?, ?, ?, 7)").bind(ids.credentialId, ids.subscriptionId, "test-encrypted-envelope", NOW, ids.assignmentId, ids.workerId, prefix + "-issuance-key", "a".repeat(64)),
    db.prepare("INSERT INTO subscription_credential_lookup_hashes (credential_id, key_version, lookup_hash, created_at) VALUES (?, ?, ?, ?)").bind(ids.credentialId, LOOKUP_KEY.version, lookupHash, NOW)
  ]);

  return {
    userId: ids.userId,
    subscriptionId: ids.subscriptionId,
    credentialId: ids.credentialId,
    assignmentId: ids.assignmentId,
    workerId: ids.workerId,
    vlessUserId,
    expiresAt,
    configText
  };
}

function resolverEnv(envelope: {
  credentialUserId: string;
  configText: string;
}): ActiveCredentialResolverEnv {
  return {
    DB: env.PRODUCTION_MIGRATION_DB,
    lookupKeys: [LOOKUP_KEY],
    async decryptCredential(ciphertext, keyVersion, _context) {
      if (ciphertext !== "test-encrypted-envelope" || keyVersion !== 1) return null;
      return JSON.stringify({ schemaVersion: 1, ...envelope });
    }
  };
}

describe("active subscription credential resolver", () => {
  it("decrypts the stored config with AES-GCM and verifies its row-bound lookup digest", async () => {
    const fixture = await seedCredentialFixture("credential-real-crypto-" + crypto.randomUUID());
    const plaintext = JSON.stringify({
      schemaVersion: 1,
      credentialUserId: fixture.vlessUserId,
      configText: fixture.configText
    });
    const encrypted = await encryptCredentialPayload(
      plaintext,
      { credentialId: fixture.credentialId, credentialVersion: 1 },
      [CREDENTIAL_KEY]
    );
    await env.PRODUCTION_MIGRATION_DB.prepare(
      "UPDATE subscription_credentials SET credential_ciphertext=?, credential_key_version=? WHERE id=?"
    ).bind(encrypted.ciphertext, encrypted.keyVersion, fixture.credentialId).run();

    const result = await resolveActiveCredentialByVlessUserId({
      DB: env.PRODUCTION_MIGRATION_DB,
      lookupKeys: [LOOKUP_KEY],
      decryptCredential: createCredentialDecryptor([CREDENTIAL_KEY])
    }, fixture.vlessUserId, NOW + 1);

    expect(result).toMatchObject({
      status: "active",
      credentialId: fixture.credentialId,
      configText: fixture.configText,
      vlessUserId: fixture.vlessUserId
    });
  });

  it("resolves the VLESS UUID and returns the exact stored customer config", async () => {
    const fixture = await seedCredentialFixture("credential-vless-" + crypto.randomUUID());
    const result = await resolveActiveCredentialByVlessUserId(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      fixture.vlessUserId,
      NOW + 1
    );

    expect(result).toMatchObject({
      status: "active",
      credentialId: fixture.credentialId,
      subscriptionId: fixture.subscriptionId,
      customerUserId: fixture.userId,
      credentialVersion: 1,
      vlessUserId: fixture.vlessUserId,
      configText: fixture.configText,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      serviceUrl: "https://edge.example.test",
      expiresAt: fixture.expiresAt
    });
  });

  it("returns the same stored config only to the owning customer", async () => {
    const fixture = await seedCredentialFixture("credential-owner-" + crypto.randomUUID());
    const resolver = resolverEnv({
      credentialUserId: fixture.vlessUserId,
      configText: fixture.configText
    });

    const allowed = await resolveActiveCredentialForCustomerSubscription(resolver, {
      subscriptionId: fixture.subscriptionId,
      customerUserId: fixture.userId,
      now: NOW + 1
    });
    const denied = await resolveActiveCredentialForCustomerSubscription(resolver, {
      subscriptionId: fixture.subscriptionId,
      customerUserId: "another-customer",
      now: NOW + 1
    });

    expect(allowed).toMatchObject({ status: "active", configText: fixture.configText });
    expect(denied).toEqual({
      status: "rejected",
      code: "credential_not_found_or_inactive"
    });
  });

  it("rejects a subscription after expiry even if its stored status is still active", async () => {
    const fixture = await seedCredentialFixture("credential-expired-" + crypto.randomUUID());
    const result = await resolveActiveCredentialForCustomerSubscription(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      {
        subscriptionId: fixture.subscriptionId,
        customerUserId: fixture.userId,
        now: fixture.expiresAt
      }
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_not_found_or_inactive"
    });
  });

  it("rejects a stored config after its bound assignment is no longer active", async () => {
    const fixture = await seedCredentialFixture("credential-failover-" + crypto.randomUUID());
    await env.PRODUCTION_MIGRATION_DB.prepare(
      "UPDATE worker_assignments SET status='failed', ended_at=? WHERE id=?"
    ).bind(NOW + 2, fixture.assignmentId).run();

    const result = await resolveActiveCredentialForCustomerSubscription(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      {
        subscriptionId: fixture.subscriptionId,
        customerUserId: fixture.userId,
        now: NOW + 3
      }
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_not_found_or_inactive"
    });
  });

  it("rejects a stored config if the assigned Worker endpoint has changed", async () => {
    const fixture = await seedCredentialFixture("credential-endpoint-drift-" + crypto.randomUUID());
    await env.PRODUCTION_MIGRATION_DB.prepare(
      "UPDATE workers SET service_url='https://replacement.example.test' WHERE id=?"
    ).bind(fixture.workerId).run();

    const result = await resolveActiveCredentialForCustomerSubscription(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      {
        subscriptionId: fixture.subscriptionId,
        customerUserId: fixture.userId,
        now: NOW + 1
      }
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_payload_invalid"
    });
  });

  it("rejects a stored config when the provisioned WebSocket path changes", async () => {
    const fixture = await seedCredentialFixture("credential-path-drift-" + crypto.randomUUID());
    await env.PRODUCTION_MIGRATION_DB.prepare(
      "UPDATE workers SET vless_endpoint_metadata_json=? WHERE id=?"
    ).bind(JSON.stringify({
      schemaVersion: 1,
      protocol: "vless",
      transport: "ws",
      publicBaseUrl: "https://edge.example.test",
      webSocketPath: "/new-ws",
      endpointRevision: "test-revision-2"
    }), fixture.workerId).run();

    const result = await resolveActiveCredentialForCustomerSubscription(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      {
        subscriptionId: fixture.subscriptionId,
        customerUserId: fixture.userId,
        now: NOW + 1
      }
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_payload_invalid"
    });
  });

  it("fails closed when the Worker has no VLESS endpoint metadata", async () => {
    const fixture = await seedCredentialFixture("credential-no-endpoint-" + crypto.randomUUID());
    await env.PRODUCTION_MIGRATION_DB.prepare(
      "UPDATE workers SET vless_endpoint_metadata_json=NULL WHERE id=?"
    ).bind(fixture.workerId).run();

    const result = await resolveActiveCredentialForCustomerSubscription(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      {
        subscriptionId: fixture.subscriptionId,
        customerUserId: fixture.userId,
        now: NOW + 1
      }
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_not_found_or_inactive"
    });
  });

  it("rejects a UUID whose lookup digest does not exist", async () => {
    const fixture = await seedCredentialFixture("credential-wrong-uuid-" + crypto.randomUUID());
    const result = await resolveActiveCredentialByVlessUserId(
      resolverEnv({
        credentialUserId: fixture.vlessUserId,
        configText: fixture.configText
      }),
      crypto.randomUUID(),
      NOW + 1
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_not_found_or_inactive"
    });
  });

  it("rejects a decrypted payload that does not match the stored lookup digest", async () => {
    const fixture = await seedCredentialFixture("credential-integrity-" + crypto.randomUUID());
    const result = await resolveActiveCredentialByVlessUserId(
      resolverEnv({
        credentialUserId: crypto.randomUUID(),
        configText: fixture.configText
      }),
      fixture.vlessUserId,
      NOW + 1
    );

    expect(result).toEqual({
      status: "rejected",
      code: "credential_payload_invalid"
    });
  });
});
