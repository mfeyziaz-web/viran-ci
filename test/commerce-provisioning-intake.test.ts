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
import { buildVlessCredentialConfig } from "../src/services/vless-credential-issuance";
import { issueVlessCredentialForCommerceJob } from "../src/services/active-credential-issuance";
import { resolveActiveCredentialForCustomerSubscription } from "../src/services/active-credential-resolver";
import { createCredentialDecryptor, type CredentialCryptoKey } from "../src/services/credential-crypto";
import { parseCommerceCredentialIntentKeyring, encryptCommerceCredentialIntent, decryptCommerceCredentialIntent } from "../src/services/commerce-credential-intent-crypto";
import { persistCommerceCredentialIntent, markCommerceCredentialIntentIssued } from "../src/services/commerce-credential-intent-store";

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

  it("allows completion checks only while the lease is strictly live", async () => {
    const { db, jobId, intakeNow } = await queueOneJob("commerce-job-complete-lease-");
    const claimed = await claimNextCommerceProvisioningJob(db, {
      now: intakeNow + 1, leaseMs: 100, jobId
    });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("test_job_not_claimed");

    await expect(completeCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: claimed.job.lockedUntil - 1
    })).resolves.toEqual({ status: "not_ready", jobId });

    await expect(completeCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: claimed.job.lockedUntil
    })).resolves.toEqual({ status: "lease_lost", jobId });

    await expect(completeCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: claimed.job.lockedUntil + 1
    })).resolves.toEqual({ status: "lease_lost", jobId });
  });

  it("rejects retry at exact lease expiry and after expiry before reclaim", async () => {
    const { db, jobId, intakeNow } = await queueOneJob("commerce-job-retry-expiry-");
    const claimed = await claimNextCommerceProvisioningJob(db, {
      now: intakeNow + 1, leaseMs: 100, jobId
    });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("test_job_not_claimed");

    await expect(retryCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: claimed.job.lockedUntil,
      errorCode: "expired_exact"
    })).resolves.toEqual({ status: "lease_lost", jobId });

    await expect(retryCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: claimed.job.lockedUntil + 1,
      errorCode: "expired_after"
    })).resolves.toEqual({ status: "lease_lost", jobId });

    const reclaimed = await claimNextCommerceProvisioningJob(db, {
      now: claimed.job.lockedUntil + 1, leaseMs: 100, jobId
    });
    expect(reclaimed.status).toBe("claimed");
    if (reclaimed.status !== "claimed") throw new Error("test_job_not_reclaimed");
    expect(reclaimed.job.lockToken).not.toBe(claimed.job.lockToken);

    await expect(retryCommerceProvisioningJob(db, {
      jobId, lockToken: claimed.job.lockToken, now: claimed.job.lockedUntil + 2,
      errorCode: "stale_owner"
    })).resolves.toEqual({ status: "lease_lost", jobId });
  });

  it("allows only one concurrent retry settlement for a live lease", async () => {
    const { db, jobId, intakeNow } = await queueOneJob("commerce-job-settle-race-");
    const claimed = await claimNextCommerceProvisioningJob(db, {
      now: intakeNow + 1, leaseMs: 10_000, jobId
    });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") throw new Error("test_job_not_claimed");

    const settledAt = claimed.job.lockedUntil - 1;
    const results = await Promise.all([
      retryCommerceProvisioningJob(db, {
        jobId, lockToken: claimed.job.lockToken, now: settledAt,
        errorCode: "runner_race"
      }),
      retryCommerceProvisioningJob(db, {
        jobId, lockToken: claimed.job.lockToken, now: settledAt,
        errorCode: "runner_race"
      })
    ]);
    expect(results.filter(result => result.status === "retry_scheduled")).toHaveLength(1);
    expect(results.filter(result => result.status === "lease_lost")).toHaveLength(1);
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


describe("commerce credential intent D1 store", () => {
  const intentKeys = parseCommerceCredentialIntentKeyring(JSON.stringify([{
    version: 3,
    secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    status: "active"
  }]));
  const credentialEncryptionKeys: CredentialCryptoKey[] = [{
    version: 1,
    secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    status: "active"
  }];
  const lookupKeys = [{
    version: 7,
    secret: "viran-test-credential-lookup-secret-material-32-bytes",
    status: "active" as const
  }];

  if (!intentKeys) throw new Error("test_intent_keyring_invalid");

  async function prepareJob(prefix: string) {
    const { db, eventId, userId } = await createPaidOrder(prefix);
    const intakeNow = Date.now() + 100;
    const intake = await intakeNextCommerceProvisioningEvent(db, {
      now: intakeNow,
      eventId
    });
    if (intake.status !== "accepted") throw new Error("test_intent_job_not_accepted");
    const jobId = intake.jobIds[0];
    const subscriptionId = intake.subscriptionIds[0];
    const now = intakeNow + 1;
    const accountId = prefix + "-account";
    const workerId = prefix + "-worker";
    const assignmentId = prefix + "-assignment";
    const endpointMetadata = JSON.stringify({
      schemaVersion: 1,
      protocol: "vless",
      transport: "ws",
      publicBaseUrl: "https://intent-edge.example.test",
      webSocketPath: "/ws",
      endpointRevision: "intent-endpoint-rev-1"
    });

    await db.prepare(`
      UPDATE subscriptions
         SET status = 'active', starts_at = ?, expires_at = ?,
             activated_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending_provision'
    `).bind(now, now + 86_400_000, now, now, subscriptionId).run();

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-token-ciphertext', 1, ?, ?)
      `).bind(accountId, prefix + "-account-label", prefix + "-cf-account", now, now),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, vless_endpoint_metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'https://intent-edge.example.test', 'active',
                  '{"protocols":["vless"]}', ?, ?, ?)
      `).bind(workerId, accountId, prefix + "-worker-name", endpointMetadata, now, now),
      db.prepare(`
        INSERT INTO worker_assignments (
          id, subscription_id, worker_id, account_id, generation, status,
          operation_type, idempotency_key, created_at, activated_at
        ) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)
      `).bind(assignmentId, subscriptionId, workerId, accountId,
        prefix + "-assignment-key", now, now)
    ]);

    const claimed = await claimNextCommerceProvisioningJob(db, {
      now: now + 1,
      leaseMs: 30_000,
      jobId
    });
    if (claimed.status !== "claimed") throw new Error("test_intent_job_not_claimed");

    return {
      db, jobId, subscriptionId, userId, workerId, assignmentId,
      endpointMetadata, now: now + 2, lockToken: claimed.job.lockToken
    };
  }

  it("persists one encrypted winner for concurrent builders and completes issue replay", async () => {
    const fixture = await prepareJob("intent-race-" + randomUUID());
    const builtA = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge.example.test",
      endpointMetadataJson: fixture.endpointMetadata,
      displayName: "Intent Replay"
    });
    const builtB = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge.example.test",
      endpointMetadataJson: fixture.endpointMetadata,
      displayName: "Intent Replay"
    });
    const identityA = {
      intentId: fixture.jobId + "-intent-a",
      jobId: fixture.jobId,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      endpointRevision: builtA.endpointRevision
    };
    const identityB = { ...identityA, intentId: fixture.jobId + "-intent-b" };
    const [encryptedA, encryptedB] = await Promise.all([
      encryptCommerceCredentialIntent(identityA, {
        credentialUserId: builtA.credentialUserId,
        configText: builtA.configText
      }, intentKeys),
      encryptCommerceCredentialIntent(identityB, {
        credentialUserId: builtB.credentialUserId,
        configText: builtB.configText
      }, intentKeys)
    ]);
    const [left, right] = await Promise.all([
      persistCommerceCredentialIntent(fixture.db, {
        identity: identityA, encrypted: encryptedA,
        lockToken: fixture.lockToken, now: fixture.now
      }),
      persistCommerceCredentialIntent(fixture.db, {
        identity: identityB, encrypted: encryptedB,
        lockToken: fixture.lockToken, now: fixture.now
      })
    ]);

    expect(["stored", "existing"]).toContain(left.status);
    expect(["stored", "existing"]).toContain(right.status);
    if (!("intent" in left) || !("intent" in right)) {
      throw new Error("test_intent_persist_failed");
    }
    expect(left.intent.intentId).toBe(right.intent.intentId);
    expect(left.intent.ciphertext).toBe(right.intent.ciphertext);

    const winnerIdentity = {
      intentId: left.intent.intentId,
      jobId: left.intent.jobId,
      subscriptionId: left.intent.subscriptionId,
      assignmentId: left.intent.assignmentId,
      workerId: left.intent.workerId,
      endpointRevision: left.intent.endpointRevision
    };
    const payload = await decryptCommerceCredentialIntent(winnerIdentity, {
      ciphertext: left.intent.ciphertext,
      keyVersion: left.intent.keyVersion
    }, intentKeys);
    expect(payload).not.toBeNull();
    if (!payload) throw new Error("test_intent_decrypt_failed");

    const persisted = await fixture.db.prepare(`
      SELECT payload_ciphertext AS ciphertext
        FROM commerce_credential_issuance_intents WHERE job_id = ?
    `).bind(fixture.jobId).first<{ ciphertext: string }>();
    expect(persisted?.ciphertext).toBe(left.intent.ciphertext);
    expect(persisted?.ciphertext).not.toContain(payload.configText);
    expect(persisted?.ciphertext).not.toContain(payload.credentialUserId);

    const issued = await issueVlessCredentialForCommerceJob({
      DB: fixture.db,
      lookupKeys,
      encryptionKeys: credentialEncryptionKeys
    }, {
      jobId: fixture.jobId,
      lockToken: fixture.lockToken,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      vlessUserId: payload.credentialUserId,
      configText: payload.configText,
      idempotencyKey: "commerce-job-issuance-" + fixture.jobId,
      requestedAt: fixture.now + 1
    });
    expect(issued.status).toBe("issued");
    if (issued.status !== "issued") throw new Error("test_intent_credential_not_issued");

    const resolved = await resolveActiveCredentialForCustomerSubscription({
      DB: fixture.db,
      lookupKeys,
      decryptCredential: createCredentialDecryptor(credentialEncryptionKeys)
    }, {
      subscriptionId: fixture.subscriptionId,
      customerUserId: fixture.userId,
      now: fixture.now + 2
    });
    expect(resolved).toMatchObject({
      status: "active",
      credentialId: issued.credentialId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      configText: payload.configText
    });

    const marked = await markCommerceCredentialIntentIssued(fixture.db, {
      jobId: fixture.jobId,
      intentId: left.intent.intentId,
      lockToken: fixture.lockToken,
      credentialId: issued.credentialId,
      now: fixture.now + 3
    });
    expect(marked).toMatchObject({
      status: "issued",
      intent: {
        status: "issued",
        credentialId: issued.credentialId,
        assignmentId: fixture.assignmentId,
        workerId: fixture.workerId
      }
    });
  });

  it("rejects an expired or reclaimed Job lease before credential issuance", async () => {
    const fixture = await prepareJob("issuance-expired-lease-" + randomUUID());
    const built = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge.example.test",
      endpointMetadataJson: fixture.endpointMetadata,
      displayName: "Lease Expiry"
    });
    const idempotencyKey = "commerce-job-issuance-" + fixture.jobId;

    await fixture.db.prepare(`
      UPDATE commerce_provisioning_jobs
         SET locked_until = ?
       WHERE id = ? AND lock_token = ?
    `).bind(Date.now() - 1, fixture.jobId, fixture.lockToken).run();

    const expired = await issueVlessCredentialForCommerceJob({
      DB: fixture.db, lookupKeys, encryptionKeys: credentialEncryptionKeys
    }, {
      jobId: fixture.jobId,
      lockToken: fixture.lockToken,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      vlessUserId: built.credentialUserId,
      configText: built.configText,
      idempotencyKey,
      requestedAt: fixture.now + 20
    });
    expect(expired).toEqual({ status: "rejected", code: "job_lease_lost" });

    const reclaimed = await claimNextCommerceProvisioningJob(fixture.db, {
      now: Date.now() + 2, leaseMs: 30_000, jobId: fixture.jobId
    });
    if (reclaimed.status !== "claimed") throw new Error("test_issuance_job_not_reclaimed");

    const stale = await issueVlessCredentialForCommerceJob({
      DB: fixture.db, lookupKeys, encryptionKeys: credentialEncryptionKeys
    }, {
      jobId: fixture.jobId,
      lockToken: fixture.lockToken,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      vlessUserId: built.credentialUserId,
      configText: built.configText,
      idempotencyKey,
      requestedAt: fixture.now + 20
    });
    expect(stale).toEqual({ status: "rejected", code: "job_lease_lost" });

    const currentOwner = await issueVlessCredentialForCommerceJob({
      DB: fixture.db, lookupKeys, encryptionKeys: credentialEncryptionKeys
    }, {
      jobId: fixture.jobId,
      lockToken: reclaimed.job.lockToken,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      vlessUserId: built.credentialUserId,
      configText: built.configText,
      idempotencyKey,
      requestedAt: fixture.now + 20
    });
    expect(currentOwner.status).toBe("issued");

    const count = await fixture.db.prepare(
      "SELECT COUNT(*) AS count FROM subscription_credentials WHERE subscription_id = ?"
    ).bind(fixture.subscriptionId).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("rolls back all credential writes if the Job lease expires inside the D1 batch", async () => {
    const fixture = await prepareJob("issuance-mid-batch-expiry-" + randomUUID());
    const built = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge.example.test",
      endpointMetadataJson: fixture.endpointMetadata,
      displayName: "Mid Batch Expiry"
    });
    const triggerName = "test_expire_job_lease_" + randomUUID().replace(/-/g, "");
    await fixture.db.prepare(`
      CREATE TRIGGER ${triggerName}
      AFTER INSERT ON subscription_credentials
      BEGIN
        UPDATE commerce_provisioning_jobs
           SET locked_until = 0,
               lock_token = 'test-reclaimed-during-issuance',
               claimed_at = locked_until + 1,
               attempt_count = attempt_count + 1
         WHERE subscription_id = NEW.subscription_id;
      END
    `).run();

    let result: Awaited<ReturnType<typeof issueVlessCredentialForCommerceJob>> | undefined;
    try {
      result = await issueVlessCredentialForCommerceJob({
        DB: fixture.db, lookupKeys, encryptionKeys: credentialEncryptionKeys
      }, {
        jobId: fixture.jobId,
        lockToken: fixture.lockToken,
        subscriptionId: fixture.subscriptionId,
        assignmentId: fixture.assignmentId,
        workerId: fixture.workerId,
        vlessUserId: built.credentialUserId,
        configText: built.configText,
        idempotencyKey: "commerce-job-mid-batch-" + fixture.jobId,
        requestedAt: fixture.now + 20
      });
    } finally {
      await fixture.db.prepare(`DROP TRIGGER ${triggerName}`).run();
    }

    expect(result).toEqual({ status: "rejected", code: "issuance_conflict" });
    const credentials = await fixture.db.prepare(
      "SELECT COUNT(*) AS count FROM subscription_credentials WHERE subscription_id = ?"
    ).bind(fixture.subscriptionId).first<{ count: number }>();
    const lookupHashes = await fixture.db.prepare(`
      SELECT COUNT(*) AS count
        FROM subscription_credential_lookup_hashes h
        JOIN subscription_credentials c ON c.id = h.credential_id
       WHERE c.subscription_id = ?
    `).bind(fixture.subscriptionId).first<{ count: number }>();
    const job = await fixture.db.prepare(
      "SELECT lock_token AS lockToken, locked_until AS lockedUntil FROM commerce_provisioning_jobs WHERE id = ?"
    ).bind(fixture.jobId).first<{ lockToken: string; lockedUntil: number }>();

    expect(credentials?.count).toBe(0);
    expect(lookupHashes?.count).toBe(0);
    expect(job?.lockToken).toBe(fixture.lockToken);
    expect(job?.lockedUntil).toBeGreaterThan(Date.now());
  });

  it("rolls back prior credential rotation if the Job is reclaimed inside the D1 batch", async () => {
    const fixture = await prepareJob("issuance-rotation-rollback-" + randomUUID());
    const firstBuilt = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge.example.test",
      endpointMetadataJson: fixture.endpointMetadata,
      displayName: "Original Assignment"
    });
    const first = await issueVlessCredentialForCommerceJob({
      DB: fixture.db, lookupKeys, encryptionKeys: credentialEncryptionKeys
    }, {
      jobId: fixture.jobId,
      lockToken: fixture.lockToken,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      vlessUserId: firstBuilt.credentialUserId,
      configText: firstBuilt.configText,
      idempotencyKey: "commerce-job-original-" + fixture.jobId,
      requestedAt: fixture.now + 5
    });
    if (first.status !== "issued") throw new Error("test_initial_credential_not_issued");

    const account = await fixture.db.prepare(
      "SELECT account_id AS accountId FROM worker_assignments WHERE id = ?"
    ).bind(fixture.assignmentId).first<{ accountId: string }>();
    if (!account) throw new Error("test_assignment_account_missing");

    const nextWorkerId = fixture.workerId + "-next";
    const nextAssignmentId = fixture.assignmentId + "-next";
    const nextEndpointMetadata = JSON.stringify({
      schemaVersion: 1,
      protocol: "vless",
      transport: "ws",
      publicBaseUrl: "https://intent-edge-next.example.test",
      webSocketPath: "/ws",
      endpointRevision: "intent-endpoint-rev-2"
    });
    await fixture.db.batch([
      fixture.db.prepare(
        "UPDATE worker_assignments SET status = 'failed', ended_at = ? WHERE id = ? AND status = 'active'"
      ).bind(fixture.now + 6, fixture.assignmentId),
      fixture.db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, vless_endpoint_metadata_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'https://intent-edge-next.example.test', 'active',
                  '{"protocols":["vless"]}', ?, ?, ?)
      `).bind(nextWorkerId, account.accountId, nextWorkerId,
        nextEndpointMetadata, fixture.now + 6, fixture.now + 6),
      fixture.db.prepare(`
        INSERT INTO worker_assignments (
          id, subscription_id, worker_id, account_id, generation, status,
          operation_type, idempotency_key, created_at, activated_at
        ) VALUES (?, ?, ?, ?, 2, 'active', 'normal', ?, ?, ?)
      `).bind(nextAssignmentId, fixture.subscriptionId, nextWorkerId,
        account.accountId, nextAssignmentId + "-key", fixture.now + 6, fixture.now + 6)
    ]);

    const nextBuilt = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge-next.example.test",
      endpointMetadataJson: nextEndpointMetadata,
      displayName: "Replacement Assignment"
    });
    const triggerName = "test_reclaim_during_rotation_" + randomUUID().replace(/-/g, "");
    await fixture.db.prepare(`
      CREATE TRIGGER ${triggerName}
      AFTER INSERT ON subscription_credentials
      BEGIN
        UPDATE commerce_provisioning_jobs
           SET locked_until = 0,
               lock_token = 'test-reclaimed-during-rotation',
               claimed_at = locked_until + 1,
               attempt_count = attempt_count + 1
         WHERE subscription_id = NEW.subscription_id;
      END
    `).run();

    let result: Awaited<ReturnType<typeof issueVlessCredentialForCommerceJob>> | undefined;
    try {
      result = await issueVlessCredentialForCommerceJob({
        DB: fixture.db, lookupKeys, encryptionKeys: credentialEncryptionKeys
      }, {
        jobId: fixture.jobId,
        lockToken: fixture.lockToken,
        subscriptionId: fixture.subscriptionId,
        assignmentId: nextAssignmentId,
        workerId: nextWorkerId,
        vlessUserId: nextBuilt.credentialUserId,
        configText: nextBuilt.configText,
        idempotencyKey: "commerce-job-replacement-" + fixture.jobId,
        requestedAt: fixture.now + 10
      });
    } finally {
      await fixture.db.prepare(`DROP TRIGGER ${triggerName}`).run();
    }

    expect(result).toEqual({ status: "rejected", code: "issuance_conflict" });
    const credentials = await fixture.db.prepare(`
      SELECT id, status, assignment_id AS assignmentId
        FROM subscription_credentials
       WHERE subscription_id = ?
       ORDER BY credential_version
    `).bind(fixture.subscriptionId).all<{
      id: string; status: string; assignmentId: string;
    }>();
    expect(credentials.results).toEqual([{
      id: first.credentialId,
      status: "active",
      assignmentId: fixture.assignmentId
    }]);

    const hashes = await fixture.db.prepare(`
      SELECT COUNT(*) AS count
        FROM subscription_credential_lookup_hashes h
        JOIN subscription_credentials c ON c.id = h.credential_id
       WHERE c.subscription_id = ?
    `).bind(fixture.subscriptionId).first<{ count: number }>();
    expect(hashes?.count).toBe(1);

    const job = await fixture.db.prepare(
      "SELECT lock_token AS lockToken, locked_until AS lockedUntil FROM commerce_provisioning_jobs WHERE id = ?"
    ).bind(fixture.jobId).first<{ lockToken: string; lockedUntil: number }>();
    expect(job?.lockToken).toBe(fixture.lockToken);
    expect(job?.lockedUntil).toBeGreaterThan(Date.now());
  });

  it("rejects a stale lease owner after a job is reclaimed", async () => {
    const fixture = await prepareJob("intent-stale-" + randomUUID());
    const firstLock = fixture.lockToken;
    const firstLease = await fixture.db.prepare(
      "SELECT locked_until AS lockedUntil FROM commerce_provisioning_jobs WHERE id = ?"
    ).bind(fixture.jobId).first<{ lockedUntil: number }>();
    if (!firstLease) throw new Error("test_intent_lease_missing");

    const reclaimed = await claimNextCommerceProvisioningJob(fixture.db, {
      now: firstLease.lockedUntil,
      leaseMs: 30_000,
      jobId: fixture.jobId
    });
    if (reclaimed.status !== "claimed") throw new Error("test_intent_job_not_reclaimed");

    const built = buildVlessCredentialConfig({
      serviceUrl: "https://intent-edge.example.test",
      endpointMetadataJson: fixture.endpointMetadata,
      displayName: "Stale Runner"
    });
    const identity = {
      intentId: fixture.jobId + "-stale-intent",
      jobId: fixture.jobId,
      subscriptionId: fixture.subscriptionId,
      assignmentId: fixture.assignmentId,
      workerId: fixture.workerId,
      endpointRevision: built.endpointRevision
    };
    const encrypted = await encryptCommerceCredentialIntent(identity, {
      credentialUserId: built.credentialUserId,
      configText: built.configText
    }, intentKeys);
    const result = await persistCommerceCredentialIntent(fixture.db, {
      identity, encrypted, lockToken: firstLock,
      now: firstLease.lockedUntil + 1
    });
    expect(result).toEqual({ status: "lease_lost" });
  });
});
