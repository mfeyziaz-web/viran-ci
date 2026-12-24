import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  ingestDataPlaneUsageReport,
  parseDataPlaneUsageReport,
  verifyDataPlaneUsageSignature
} from "../src/services/data-plane-usage-ingestion";
import type { DataPlaneUsageReport } from "../src/providers/data-plane";

const report: DataPlaneUsageReport = {
  batchId: "batch-001",
  idempotencyKey: "usage:lease-001:epoch-1:seq-1",
  sourceInstanceId: "service-worker-001",
  measurementEpoch: "epoch-1",
  sequenceNumber: 1,
  subscriptionId: "subscription-001",
  assignmentId: "assignment-001",
  workerId: "worker-001",
  leaseId: "lease-001",
  bytesUp: 1200,
  bytesDown: 3400,
  observedAt: 1_800_000_000_000
};

async function sign(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const value = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(value), x => x.toString(16).padStart(2, "0")).join("");
  return `sha256=${hex}`;
}

describe("Data Plane usage report boundary", () => {
  it("accepts a structurally valid report with a durable stream identity", () => {
    expect(parseDataPlaneUsageReport(report)).toEqual(report);
  });

  it("rejects unknown shapes, missing stream identity and unsafe counters", () => {
    expect(parseDataPlaneUsageReport(null)).toBeNull();
    expect(parseDataPlaneUsageReport({ ...report, measurementEpoch: "" })).toBeNull();
    expect(parseDataPlaneUsageReport({ ...report, bytesUp: -1 })).toBeNull();
    expect(parseDataPlaneUsageReport({ ...report, sequenceNumber: 1.5 })).toBeNull();
    expect(parseDataPlaneUsageReport({ ...report, unexpected: "ignored?" })).toBeNull();
    expect(parseDataPlaneUsageReport({ ...report, observedAt: Number.MAX_SAFE_INTEGER + 1 })).toBeNull();
  });

  it("verifies HMAC-SHA256 over the exact request body", async () => {
    const secret = "viran-test-only-secret-material-32-bytes";
    const body = JSON.stringify(report);
    const signature = await sign(body, secret);
    await expect(verifyDataPlaneUsageSignature(body, signature, secret)).resolves.toBe(true);
    await expect(verifyDataPlaneUsageSignature(body + " ", signature, secret)).resolves.toBe(false);
    await expect(verifyDataPlaneUsageSignature(body, signature, "short")).resolves.toBe(false);
  });
});

function makeRacingUsageDatabase(
  existingRow: {
    batch_id: string;
    idempotency_key: string;
    payload_hash: string;
    integrity_status: string;
  }
): D1Database {
  let reads = 0;
  let batchCalls = 0;
  const database = {
    prepare(_sql: string) {
      return {
        bind(..._values: unknown[]) {
          return {
            async all() {
              reads += 1;
              return { results: reads === 1 ? [] : [existingRow] };
            },
            async first() {
              return {
                reporting_mode: "data_plane_stream",
                reporting_state: "pending",
                reservation_state: "held",
                reservation_held_bytes: 10_000,
                status: "active",
                subscription_id: report.subscriptionId,
                assignment_id: report.assignmentId,
                worker_id: report.workerId,
                source_instance_id: report.sourceInstanceId,
                measurement_epoch: report.measurementEpoch,
                issued_at: report.observedAt - 1_000,
                expires_at: report.observedAt + 86_400_000,
                closed_at: null,
                reporting_cutoff_at: report.observedAt + 172_800_000
              };
            }
          };
        }
      };
    },
    async batch(_statements: unknown[]) {
      batchCalls += 1;
      throw new Error("UNIQUE constraint failed: usage_batches.idempotency_key");
    },
    getBatchCalls() {
      return batchCalls;
    }
  };
  return database as unknown as D1Database & { getBatchCalls(): number };
}

async function reportPayloadHash(value: DataPlaneUsageReport): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value))
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}


describe("Data Plane usage ingestion idempotency races", () => {
  it("recovers a concurrent identical usage retry as duplicate", async () => {
    const database = makeRacingUsageDatabase({
      batch_id: report.batchId,
      idempotency_key: report.idempotencyKey,
      payload_hash: await reportPayloadHash(report),
      integrity_status: "validated"
    });

    const result = await ingestDataPlaneUsageReport(
      database,
      report,
      1_800_000_000_001
    );

    expect(result).toEqual({ status: "duplicate", batchId: report.batchId });
    expect((database as D1Database & { getBatchCalls(): number }).getBatchCalls()).toBe(1);
  });

  it("classifies a concurrent lease-sequence collision as an idempotency conflict", async () => {
    const database = makeRacingUsageDatabase({
      batch_id: "other-batch",
      idempotency_key: "other-idempotency-key",
      payload_hash: "f".repeat(64),
      integrity_status: "validated"
    });

    const result = await ingestDataPlaneUsageReport(
      database,
      report,
      1_800_000_000_002
    );

    expect(result).toEqual({ status: "rejected", code: "idempotency_conflict" });
    expect((database as D1Database & { getBatchCalls(): number }).getBatchCalls()).toBe(1);
  });
});

type UsageFixture = {
  userId: string;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  leaseId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
};

async function seedUsageFixture(
  database: D1Database,
  prefix: string,
  quotaBytes = 20_000,
  leaseGrantBytes = 10_000,
  reportingMode: "data_plane_stream" | "quota_do_final" = "data_plane_stream",
  reservationReleasedAt: number | null = null
): Promise<UsageFixture> {
  const now = 1_800_000_000_000;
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
    leaseId: prefix + "-lease",
    sourceInstanceId: prefix + "-source",
    measurementEpoch: prefix + "-epoch"
  };

  await database.batch([
    database.prepare("INSERT INTO users (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)").bind(ids.userId, now, now),
    database.prepare("INSERT INTO products (id, code, name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)").bind(ids.productId, prefix + "-code", "Usage test product", now, now),
    database.prepare("INSERT INTO product_versions (id, product_id, version_number, quota_bytes, duration_seconds, price_irr, currency_code, display_quota_value, display_quota_unit, status, created_at) VALUES (?, ?, 1, ?, 86400, 1000, 'IRR', 1, 'GB', 'active', ?)").bind(ids.productVersionId, ids.productId, quotaBytes, now),
    database.prepare("INSERT INTO orders (id, order_number, customer_user_id, status, currency_code, subtotal_irr, discount_irr, total_irr, idempotency_key, created_at) VALUES (?, ?, ?, 'pending_payment', 'IRR', 1000, 0, 1000, ?, ?)").bind(ids.orderId, prefix + "-order-number", ids.userId, prefix + "-order-key", now),
    database.prepare("INSERT INTO order_items (id, order_id, customer_user_id, product_id, product_version_id, snapshot_title, snapshot_quota_bytes, snapshot_duration_seconds, snapshot_unit_price_irr, snapshot_currency_code, quantity, line_total_irr, created_at) VALUES (?, ?, ?, ?, ?, 'Usage test', ?, 86400, 1000, 'IRR', 1, 1000, ?)").bind(ids.orderItemId, ids.orderId, ids.userId, ids.productId, ids.productVersionId, quotaBytes, now),
    database.prepare("INSERT INTO subscriptions (id, customer_user_id, order_item_id, status, quota_bytes, used_bytes, reserved_bytes, starts_at, expires_at, activated_at, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, 0, 0, ?, ?, ?, ?, ?)").bind(ids.subscriptionId, ids.userId, ids.orderItemId, quotaBytes, now, now + 86_400_000, now, now, now),
    database.prepare("INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, created_at, updated_at) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)").bind(ids.accountId, prefix + "-account-label", prefix + "-cf-account", now, now),
    database.prepare("INSERT INTO workers (id, account_id, worker_name, status, protocol_capabilities_json, created_at, updated_at) VALUES (?, ?, ?, 'active', '{\"protocols\":[\"vless\"]}', ?, ?)").bind(ids.workerId, ids.accountId, prefix + "-worker-name", now, now),
    database.prepare("INSERT INTO worker_assignments (id, subscription_id, worker_id, account_id, generation, status, operation_type, idempotency_key, created_at, activated_at) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?)").bind(ids.assignmentId, ids.subscriptionId, ids.workerId, ids.accountId, prefix + "-assignment-key", now, now),
    database.prepare("INSERT INTO quota_leases (id, subscription_id, assignment_id, worker_id, granted_bytes, consumed_reported_bytes, remaining_bytes, status, idempotency_key, issued_at, expires_at, reporting_mode, session_id, source_instance_id, measurement_epoch, reporting_cutoff_at, reporting_state, reservation_state, reservation_held_bytes, reservation_released_at) VALUES (?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'held', ?, ?)").bind(ids.leaseId, ids.subscriptionId, ids.assignmentId, ids.workerId, leaseGrantBytes, leaseGrantBytes, prefix + "-lease-key", now, now + 86_400_000, reportingMode, prefix + "-session", ids.sourceInstanceId, ids.measurementEpoch, (reportingMode === "quota_do_final" ? now + 86_400_000 + 600_000 : now + 172_800_000), leaseGrantBytes, reservationReleasedAt)
  ]);

  if (reportingMode === "data_plane_stream") {
    const keyId = prefix + "-signing-key";
    const challengeId = prefix + "-key-challenge";
    const activationAt = now - 10;
    await database.batch([
      database.prepare("INSERT INTO data_plane_source_instances (source_instance_id, account_id, worker_id, status, created_at, updated_at) VALUES (?, ?, ?, 'provisioning', ?, ?)").bind(ids.sourceInstanceId, ids.accountId, ids.workerId, now - 20, now - 20),
      database.prepare("INSERT INTO data_plane_signing_keys (key_id, source_instance_id, key_version, algorithm, public_key_raw, status, created_at) VALUES (?, ?, 1, 'Ed25519', ?, 'pending', ?)").bind(keyId, ids.sourceInstanceId, new Uint8Array(32).fill(107), now - 20),
      database.prepare("INSERT INTO data_plane_key_challenges (challenge_id, source_instance_id, key_id, key_version, purpose, nonce_hash, contract_version, issued_at, expires_at, operation_id, request_fingerprint) VALUES (?, ?, ?, 1, 'enrollment', ?, 1, ?, ?, ?, ?)").bind(challengeId, ids.sourceInstanceId, keyId, "a".repeat(64), now - 20, now + 1_000, prefix + "-enroll-op", "b".repeat(64))
    ]);
    await database.batch([
      database.prepare("UPDATE data_plane_key_challenges SET result='verified', consumed_at=?, completion_operation_id=?, completion_fingerprint=?, completion_result='activated' WHERE challenge_id=?").bind(activationAt, prefix + "-complete-op", "c".repeat(64), challengeId),
      database.prepare("UPDATE data_plane_signing_keys SET status='active', activated_at=? WHERE key_id=?").bind(activationAt, keyId),
      database.prepare("UPDATE data_plane_source_instances SET status='active', activated_at=?, updated_at=? WHERE source_instance_id=?").bind(activationAt, activationAt, ids.sourceInstanceId),
      database.prepare("INSERT INTO data_plane_lease_signing_key_pins (lease_id, source_instance_id, key_id, key_version, pinned_at) VALUES (?, ?, ?, 1, ?)").bind(ids.leaseId, ids.sourceInstanceId, keyId, now)
    ]);
  }

  return {
    userId: ids.userId,
    subscriptionId: ids.subscriptionId,
    assignmentId: ids.assignmentId,
    workerId: ids.workerId,
    leaseId: ids.leaseId,
    sourceInstanceId: ids.sourceInstanceId,
    measurementEpoch: ids.measurementEpoch
  };
}

function fixtureReport(fixture: UsageFixture, suffix: string): DataPlaneUsageReport {
  return {
    ...report,
    batchId: "batch-" + suffix,
    idempotencyKey: "usage:" + suffix + ":sequence-1",
    sourceInstanceId: fixture.sourceInstanceId,
    measurementEpoch: fixture.measurementEpoch,
    subscriptionId: fixture.subscriptionId,
    assignmentId: fixture.assignmentId,
    workerId: fixture.workerId,
    leaseId: fixture.leaseId
  };
}

describe("actual D1 usage ingestion integration", () => {
  it("applies a usage batch once and returns duplicate for a later identical retry", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-once-" + suffix);
    const value = fixtureReport(fixture, suffix);

    const accepted = await ingestDataPlaneUsageReport(database, value, 1_800_000_000_001);
    const duplicate = await ingestDataPlaneUsageReport(database, value, 1_800_000_000_002);

    expect(accepted).toEqual({ status: "accepted", batchId: value.batchId });
    expect(duplicate).toEqual({ status: "duplicate", batchId: value.batchId });

    const state = await database.prepare("SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, COUNT(u.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id = s.id LEFT JOIN usage_batches u ON u.lease_id = l.id WHERE s.id = ? GROUP BY s.id, l.id").bind(fixture.subscriptionId).first<{
      used_bytes: number;
      reserved_bytes: number;
      consumed_reported_bytes: number;
      remaining_bytes: number;
      batch_count: number;
    }>();

    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });

  it("rejects quota-DO-final leases before attempting Stream ingestion", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database, "usage-do-mode-" + suffix, 20_000, 10_000, "quota_do_final"
    );

    const result = await ingestDataPlaneUsageReport(
      database, fixtureReport(fixture, suffix), 1_800_000_000_001
    );

    expect(result).toEqual({ status: "rejected", code: "reporting_mode_mismatch" });
    const state = await database.prepare(
      "SELECT s.reserved_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{reserved_bytes:number;batch_count:number}>();
    expect(state).toEqual({ reserved_bytes: 10_000, batch_count: 0 });
  });

  it.each(["sourceInstanceId", "measurementEpoch"] as const)(
    "rejects a mismatched %s before inserting a usage batch",
    async field => {
      const database = env.PRODUCTION_MIGRATION_DB;
      const suffix = crypto.randomUUID();
      const fixture = await seedUsageFixture(database, "usage-identity-" + suffix);
      const value = fixtureReport(fixture, suffix);
      value[field] = value[field] + "-wrong";

      const result = await ingestDataPlaneUsageReport(
        database, value, 1_800_000_000_001
      );

      expect(result).toEqual({ status: "rejected", code: "stream_identity_mismatch" });
      const count = await database.prepare(
        "SELECT COUNT(*) AS count FROM usage_batches WHERE lease_id=?"
      ).bind(fixture.leaseId).first<{count:number}>();
      expect(count?.count).toBe(0);
    }
  );

  it("accepts a Usage report received at the exact Lease reporting cutoff", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-cutoff-equality-" + suffix);
    const reportingCutoff = 1_800_172_800_000;
    const value = fixtureReport(fixture, suffix);

    const result = await ingestDataPlaneUsageReport(database, value, reportingCutoff);

    expect(result).toEqual({ status: "accepted", batchId: value.batchId });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.reporting_cutoff_at, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number;
      reporting_cutoff_at: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      reporting_cutoff_at: reportingCutoff,
      batch_count: 1
    });
  });

  it("rejects reports received after the Lease reporting cutoff", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-cutoff-" + suffix);
    const cutoff = 1_800_172_800_000;

    const result = await ingestDataPlaneUsageReport(
      database, fixtureReport(fixture, suffix), cutoff + 1
    );

    expect(result).toEqual({ status: "rejected", code: "reporting_cutoff_passed" });
  });

  it("rejects traffic observed one millisecond before Lease issuance", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-observation-before-issuance-" + suffix);
    const issuedAt = 1_800_000_000_000;
    const value = {
      ...fixtureReport(fixture, suffix),
      observedAt: issuedAt - 1
    };

    const result = await ingestDataPlaneUsageReport(database, value, issuedAt);

    expect(result).toEqual({
      status: "rejected",
      code: "observed_outside_lease_window"
    });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });

  it("rejects traffic observed after operational expiry even when received within grace", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-observation-window-" + suffix);
    const value = {
      ...fixtureReport(fixture, suffix),
      observedAt: 1_800_086_400_001
    };

    const result = await ingestDataPlaneUsageReport(
      database, value, 1_800_086_400_002
    );

    expect(result).toEqual({
      status: "rejected",
      code: "observed_outside_lease_window"
    });
  });

  it("accepts traffic observed at the exact operational expiry boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-observation-at-expiry-" + suffix);
    const expiresAt = 1_800_086_400_000;
    const value = {
      ...fixtureReport(fixture, suffix),
      observedAt: expiresAt
    };

    const result = await ingestDataPlaneUsageReport(database, value, expiresAt);

    expect(result).toEqual({ status: "accepted", batchId: value.batchId });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });

  it("accepts traffic observed at the exact explicit Lease closure boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-observation-at-closure-" + suffix);
    const closedAt = 1_800_000_000_500;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = {
      ...fixtureReport(fixture, suffix),
      observedAt: closedAt
    };

    const result = await ingestDataPlaneUsageReport(database, value, closedAt);

    expect(result).toEqual({ status: "accepted", batchId: value.batchId });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string;
      closed_at: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      status: "revoked",
      closed_at: closedAt,
      batch_count: 1
    });
  });

  it("accepts a pre-closure report from a revoked Lease when received before cutoff", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-revoked-late-" + suffix);
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(1_800_000_000_500, fixture.leaseId).run();

    const result = await ingestDataPlaneUsageReport(
      database, fixtureReport(fixture, suffix), 1_800_000_002_000
    );

    expect(result).toEqual({ status: "accepted", batchId: "batch-" + suffix });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.reservation_held_bytes FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes:number;reserved_bytes:number;status:string;reservation_held_bytes:number
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      status: "revoked",
      reservation_held_bytes: 5400
    });
  });

  it("rolls back the inbox row and all quota changes when a usage report exceeds its lease grant", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-rollback-" + suffix, 20_000, 1_000);
    const value = {
      ...fixtureReport(fixture, suffix),
      bytesUp: 900,
      bytesDown: 600
    };

    const result = await ingestDataPlaneUsageReport(database, value, 1_800_000_000_003);
    expect(result).toEqual({ status: "rejected", code: "usage_report_not_accepted" });

    const state = await database.prepare("SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id = l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id = s.id WHERE s.id = ?").bind(fixture.subscriptionId).first<{
      used_bytes: number;
      reserved_bytes: number;
      consumed_reported_bytes: number;
      remaining_bytes: number;
      batch_count: number;
    }>();

    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 1000,
      consumed_reported_bytes: 0,
      remaining_bytes: 1000,
      batch_count: 0
    });
  });

  it("serializes concurrent identical reports into one accepted batch and one duplicate", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-concurrent-" + suffix);
    const value = fixtureReport(fixture, suffix);

    const results = await Promise.all([
      ingestDataPlaneUsageReport(database, value, 1_800_000_000_004),
      ingestDataPlaneUsageReport(database, value, 1_800_000_000_005)
    ]);

    expect(results.map(result => result.status).sort()).toEqual(["accepted", "duplicate"]);

    const state = await database.prepare("SELECT s.used_bytes, s.reserved_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id = l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id = s.id WHERE s.id = ?").bind(fixture.subscriptionId).first<{
      used_bytes: number;
      reserved_bytes: number;
      batch_count: number;
    }>();

    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      batch_count: 1
    });
  });
});



describe("Usage observation equal to receipt boundary", () => {
  it("accepts a report observed at the exact receipt timestamp and commits accounting once", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-observation-equals-receipt-" + suffix);
    const value = fixtureReport(fixture, suffix);
    const receivedAt = value.observedAt;

    const result = await ingestDataPlaneUsageReport(database, value, receivedAt);

    expect(result).toEqual({ status: "accepted", batchId: value.batchId });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({ used_bytes: 4600, reserved_bytes: 5400, batch_count: 1 });
  });
});


describe("Usage observation and receipt ordering", () => {
  it("rejects a future-observed report before querying or mutating D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-future-observed-" + suffix);
    const value = fixtureReport(fixture, suffix);
    const receivedAt = value.observedAt;
    value.observedAt = receivedAt + 1;

    const result = await ingestDataPlaneUsageReport(database, value, receivedAt);

    expect(result).toEqual({ status: "rejected", code: "observation_after_receipt" });
    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({ used_bytes: 0, reserved_bytes: 10_000, batch_count: 0 });
  });

  it("rejects future observation at the D1 commit boundary even when application preflight is bypassed", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-future-observed-trigger-" + suffix);
    const value = fixtureReport(fixture, suffix);
    const receivedAt = value.observedAt;
    const observedAt = receivedAt + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "a".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({ used_bytes: 0, reserved_bytes: 10_000, batch_count: 0 });
  });

  it("rejects pre-issuance observation at the D1 commit boundary when application preflight is bypassed", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-before-issued-trigger-" + suffix);
    const value = fixtureReport(fixture, suffix);
    const issuedAt = 1_800_000_000_000;
    const observedAt = issuedAt - 1;
    const receivedAt = issuedAt;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "d".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });


  it("accepts observation at the exact Lease issuance timestamp at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-at-issued-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ issued_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at;
    const receivedAt = observedAt;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "e".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });



  it("accepts observation at exact Lease issuance when receipt occurs later at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-issued-later-receipt-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ issued_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at;
    const receivedAt = observedAt + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "f".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });



  it("accepts observation one millisecond after Lease issuance at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-issued-plus-one-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ issued_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at + 1;
    const receivedAt = observedAt;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "9".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });

  it("rejects observation one millisecond after Lease expiry at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-expired-plus-one-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.expires_at + 1;
    const receivedAt = observedAt;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "b".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });



  it("accepts observation at the exact Lease expiry timestamp at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-expiry-equality-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.expires_at;
    const receivedAt = observedAt;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "c".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });


  it("accepts exact Lease-expiry observation when Usage is received one millisecond later at D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-expiry-later-receipt-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.expires_at;
    const receivedAt = observedAt + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "d".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });


  it("accepts exact Lease-expiry observation received at the exact reporting cutoff in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-expiry-at-cutoff-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.expires_at;
    const receivedAt = lease.reporting_cutoff_at;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "e".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });


  it("rejects Usage received one millisecond after the reporting cutoff at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-after-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.expires_at;
    const receivedAt = lease.reporting_cutoff_at + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "f".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });


  it("accepts exact Lease-closure observation received at the exact reporting cutoff in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-closure-at-cutoff-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = closedAt;
    const receivedAt = lease.reporting_cutoff_at;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "a".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });


  it("rejects observation one millisecond after explicit Lease closure at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-closure-plus-one-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = closedAt + 1;
    const receivedAt = observedAt;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "b".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });


  it("rejects Usage received after reporting cutoff even when observed before explicit Lease closure at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-closure-after-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = closedAt;
    const receivedAt = lease.reporting_cutoff_at + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "c".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });


  it("rejects post-cutoff Usage receipt for an observation before explicit Lease closure in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-preclosure-after-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = closedAt - 1;
    const receivedAt = lease.reporting_cutoff_at + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "d".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });

});


  it("accepts pre-closure Usage observation received at the exact reporting cutoff in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-preclosure-at-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = closedAt - 1;
    const receivedAt = lease.reporting_cutoff_at;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "e".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });


  it("accepts Lease-issuance observation received at the exact reporting cutoff in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-issuance-at-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at, expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number; expires_at: number; reporting_cutoff_at: number;
    }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at;
    const receivedAt = lease.reporting_cutoff_at;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "f".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toBeDefined();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4600,
      reserved_bytes: 5400,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 4600,
      remaining_bytes: 5400,
      batch_count: 1
    });
  });


  it("rejects Lease-issuance Usage observation received one millisecond after reporting cutoff in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-issuance-after-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at, expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number; expires_at: number; reporting_cutoff_at: number;
    }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.expires_at - 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at;
    const receivedAt = lease.reporting_cutoff_at + 1;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "a".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow();

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  });


  it("accepts Lease-issuance Usage observation at exact reporting cutoff after explicit closure in D1", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-issuance-closure-cutoff-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at, expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number; expires_at: number; reporting_cutoff_at: number;
    }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.issued_at + 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at;
    const receivedAt = lease.reporting_cutoff_at;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "a".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toHaveLength(2);

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4_600,
      reserved_bytes: 5_400,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 4_600,
      remaining_bytes: 5_400,
      batch_count: 1
    });
  });


  it("accepts Usage observed exactly at Lease issuance and closure at the D1 commit boundary", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "usage-issuance-equals-closure-trigger-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number; reporting_cutoff_at: number;
    }>();
    if (!lease) throw new Error("Lease fixture was not created");
    const closedAt = lease.issued_at;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();
    const value = fixtureReport(fixture, suffix);
    const observedAt = lease.issued_at;
    const receivedAt = lease.reporting_cutoff_at;
    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
      value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
      value.idempotencyKey, "b".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).resolves.toHaveLength(2);

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
      consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 4_600,
      reserved_bytes: 5_400,
      status: "revoked",
      closed_at: closedAt,
      consumed_reported_bytes: 4_600,
      remaining_bytes: 5_400,
      batch_count: 1
    });
  });


it("rejects Usage observed exactly at explicit Lease closure when received one millisecond after reporting cutoff at D1", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-closure-equals-after-cutoff-" + suffix);
  const lease = await database.prepare(
    "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
  ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
  if (!lease) throw new Error("Lease fixture was not created");
  const closedAt = lease.expires_at - 1;
  await database.prepare(
    "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
  ).bind(closedAt, fixture.leaseId).run();
  const value = fixtureReport(fixture, suffix);
  const observedAt = closedAt;
  const receivedAt = lease.reporting_cutoff_at + 1;
  const internalId = "usage_" + suffix;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
    value.idempotencyKey, "c".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const validate = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, validate])).rejects.toThrow();

  const state = await database.prepare(
    "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
  ).bind(fixture.subscriptionId).first<{
    used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
    consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    used_bytes: 0,
    reserved_bytes: 10_000,
    status: "revoked",
    closed_at: closedAt,
    consumed_reported_bytes: 0,
    remaining_bytes: 10_000,
    batch_count: 0
  });
});


it("accepts Usage observed exactly at explicit Lease closure when received at the exact reporting cutoff in D1", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-closure-equals-at-cutoff-" + suffix);
  const lease = await database.prepare(
    "SELECT expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
  ).bind(fixture.leaseId).first<{ expires_at: number; reporting_cutoff_at: number }>();
  if (!lease) throw new Error("Lease fixture was not created");
  const closedAt = lease.expires_at - 1;
  await database.prepare(
    "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
  ).bind(closedAt, fixture.leaseId).run();
  const value = fixtureReport(fixture, suffix);
  const observedAt = closedAt;
  const receivedAt = lease.reporting_cutoff_at;
  const internalId = "usage_" + suffix;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
    value.idempotencyKey, "d".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const validate = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, validate])).resolves.toHaveLength(2);

  const state = await database.prepare(
    "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
  ).bind(fixture.subscriptionId).first<{
    used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
    consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    used_bytes: 4_600,
    reserved_bytes: 5_400,
    status: "revoked",
    closed_at: closedAt,
    consumed_reported_bytes: 4_600,
    remaining_bytes: 5_400,
    batch_count: 1
  });
});


it("accepts Usage observed exactly at explicit Lease closure one millisecond after issuance in D1", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-closure-after-issuance-trigger-" + suffix);
  const lease = await database.prepare(
    "SELECT issued_at, expires_at, reporting_cutoff_at FROM quota_leases WHERE id=?"
  ).bind(fixture.leaseId).first<{
    issued_at: number; expires_at: number; reporting_cutoff_at: number;
  }>();
  if (!lease) throw new Error("Lease fixture was not created");
  const closedAt = lease.issued_at + 1;
  await database.prepare(
    "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
  ).bind(closedAt, fixture.leaseId).run();
  const value = fixtureReport(fixture, suffix);
  const observedAt = closedAt;
  const receivedAt = lease.reporting_cutoff_at;
  const internalId = "usage_" + suffix;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
    value.idempotencyKey, "e".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const validate = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, validate])).resolves.toHaveLength(2);

  const state = await database.prepare(
    "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
  ).bind(fixture.subscriptionId).first<{
    used_bytes: number; reserved_bytes: number; status: string; closed_at: number;
    consumed_reported_bytes: number; remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    used_bytes: 4_600,
    reserved_bytes: 5_400,
    status: "revoked",
    closed_at: closedAt,
    consumed_reported_bytes: 4_600,
    remaining_bytes: 5_400,
    batch_count: 1
  });
});


it("rejects Usage observed one millisecond after receipt at the D1 commit boundary", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-observation-after-receipt-trigger-" + suffix);
  const lease = await database.prepare(
    "SELECT issued_at FROM quota_leases WHERE id=?"
  ).bind(fixture.leaseId).first<{ issued_at: number }>();
  if (!lease) throw new Error("Lease fixture was not created");
  const observedAt = lease.issued_at + 1;
  const receivedAt = lease.issued_at;
  const value = fixtureReport(fixture, suffix);
  const internalId = "usage_" + suffix;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, observedAt, receivedAt,
    value.idempotencyKey, "f".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const validate = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, validate])).rejects.toThrow();

  const state = await database.prepare(
    "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
  ).bind(fixture.subscriptionId).first<{
    used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
    remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    used_bytes: 0,
    reserved_bytes: 10_000,
    consumed_reported_bytes: 0,
    remaining_bytes: 10_000,
    batch_count: 0
  });
});

it("rejects mutation of a validated Usage batch at the D1 commit boundary", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-validated-immutable-" + suffix);
  const value = fixtureReport(fixture, suffix);
  const internalId = "usage_" + suffix;
  const receivedAt = value.observedAt + 1;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, value.observedAt, receivedAt,
    value.idempotencyKey, "d".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const validate = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, validate])).resolves.toHaveLength(2);

  const mutate = database.prepare(
    "UPDATE usage_batches SET received_at = received_at + 1 WHERE id=?"
  ).bind(internalId);
  await expect(database.batch([mutate])).rejects.toThrow();

  const state = await database.prepare(
    "SELECT u.integrity_status, u.received_at, s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM usage_batches u JOIN subscriptions s ON s.id=u.subscription_id JOIN quota_leases l ON l.id=u.lease_id WHERE u.id=?"
  ).bind(internalId).first<{
    integrity_status: string; received_at: number; used_bytes: number;
    reserved_bytes: number; consumed_reported_bytes: number;
    remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    integrity_status: "validated",
    received_at: receivedAt,
    used_bytes: 4_600,
    reserved_bytes: 5_400,
    consumed_reported_bytes: 4_600,
    remaining_bytes: 5_400,
    batch_count: 1
  });
});

it("rejects stream identity mutation during Usage validation at the D1 commit boundary", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-identity-mutation-validation-" + suffix);
  const value = fixtureReport(fixture, suffix);
  const internalId = "usage_" + suffix;
  const receivedAt = value.observedAt + 1;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, value.observedAt, receivedAt,
    value.idempotencyKey, "e".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const tamperedValidation = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated', source_instance_id=source_instance_id || '-tampered' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, tamperedValidation])).rejects.toThrow();

  const state = await database.prepare(
    "SELECT s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
  ).bind(fixture.subscriptionId).first<{
    used_bytes: number; reserved_bytes: number; consumed_reported_bytes: number;
    remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    used_bytes: 0,
    reserved_bytes: 10_000,
    consumed_reported_bytes: 0,
    remaining_bytes: 10_000,
    batch_count: 0
  });
});


it("rejects deletion of received and validated Usage batches at the D1 commit boundary", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-delete-immutable-" + suffix);
  const value = fixtureReport(fixture, suffix);
  const internalId = "usage_" + suffix;
  const receivedAt = value.observedAt + 1;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber, value.bytesUp,
    value.bytesDown, value.bytesUp + value.bytesDown, value.observedAt, receivedAt,
    value.idempotencyKey, "f".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );

  await insert.run();

  const deleteReceived = database.prepare(
    "DELETE FROM usage_batches WHERE id=?"
  ).bind(internalId);
  await expect(deleteReceived.run()).rejects.toThrow();

  const received = await database.prepare(
    "SELECT integrity_status, accounting_applied FROM usage_batches WHERE id=?"
  ).bind(internalId).first<{ integrity_status: string; accounting_applied: number }>();
  expect(received).toEqual({ integrity_status: "received", accounting_applied: 0 });

  await database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId).run();

  const deleteValidated = database.prepare(
    "DELETE FROM usage_batches WHERE id=?"
  ).bind(internalId);
  await expect(deleteValidated.run()).rejects.toThrow();

  const state = await database.prepare(
    "SELECT u.integrity_status, u.accounting_applied, s.used_bytes, s.reserved_bytes, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM usage_batches u JOIN subscriptions s ON s.id=u.subscription_id JOIN quota_leases l ON l.id=u.lease_id WHERE u.id=?"
  ).bind(internalId).first<{
    integrity_status: string; accounting_applied: number; used_bytes: number;
    reserved_bytes: number; consumed_reported_bytes: number;
    remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    integrity_status: "validated",
    accounting_applied: 1,
    used_bytes: 4_600,
    reserved_bytes: 5_400,
    consumed_reported_bytes: 4_600,
    remaining_bytes: 5_400,
    batch_count: 1
  });
});

it("rejects deletion of a quota Lease in both accounting modes and preserves its held reservation at the D1 boundary", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;

  for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "quota-lease-delete-immutable-" + reportingMode + "-" + suffix,
      20_000,
      10_000,
      reportingMode
    );

    const removeLease = database.prepare(
      "DELETE FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId);
    await expect(removeLease.run()).rejects.toThrow("quota_lease_is_immutable");

    const state = await database.prepare(
      "SELECT l.status, l.reporting_state, l.reservation_state, l.reservation_held_bytes, l.granted_bytes, s.used_bytes, s.reserved_bytes, (SELECT COUNT(*) FROM quota_leases WHERE id=l.id) AS lease_count FROM quota_leases l JOIN subscriptions s ON s.id=l.subscription_id WHERE l.id=?"
    ).bind(fixture.leaseId).first<{
      status: string; reporting_state: string; reservation_state: string;
      reservation_held_bytes: number; granted_bytes: number;
      used_bytes: number; reserved_bytes: number; lease_count: number;
    }>();

    expect(state).toEqual({
      status: "active",
      reporting_state: "pending",
      reservation_state: "held",
      reservation_held_bytes: 10_000,
      granted_bytes: 10_000,
      used_bytes: 0,
      reserved_bytes: 10_000,
      lease_count: 1
    });
  }
});


it("independently rejects mutation of every issued quota Lease grant identity field at the D1 boundary", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const mutations = [
    "id=id || '-tampered'",
    "subscription_id=subscription_id || '-tampered'",
    "assignment_id=assignment_id || '-tampered'",
    "worker_id=worker_id || '-tampered'",
    "granted_bytes=granted_bytes+1",
    "idempotency_key=idempotency_key || '-tampered'",
    "issued_at=issued_at+1",
    "expires_at=expires_at+1"
  ];

  for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "quota-lease-grant-identity-fields-" + reportingMode + "-" + suffix,
      20_000,
      10_000,
      reportingMode
    );

    const selectIdentity = () => database.prepare(
      "SELECT id, subscription_id, assignment_id, worker_id, granted_bytes, idempotency_key, issued_at, expires_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      id: string; subscription_id: string; assignment_id: string; worker_id: string;
      granted_bytes: number; idempotency_key: string; issued_at: number; expires_at: number;
    }>();

    const before = await selectIdentity();
    if (!before) throw new Error("Lease fixture was not created");

    for (const mutation of mutations) {
      const update = database.prepare(
        `UPDATE quota_leases SET ${mutation} WHERE id=?`
      ).bind(fixture.leaseId);
      await expect(update.run()).rejects.toThrow("quota_lease_grant_identity_is_immutable");
      expect(await selectIdentity()).toEqual(before);
    }

    const accounting = await database.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id=?"
    ).bind(fixture.subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>();
    expect(accounting).toEqual({ used_bytes: 0, reserved_bytes: 10_000 });
  }
});

it("keeps every issued quota Lease grant identity field immutable after explicit closure", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;
  const mutations = [
    "id=id || '-tampered'",
    "subscription_id=subscription_id || '-tampered'",
    "assignment_id=assignment_id || '-tampered'",
    "worker_id=worker_id || '-tampered'",
    "granted_bytes=granted_bytes+1",
    "idempotency_key=idempotency_key || '-tampered'",
    "issued_at=issued_at+1",
    "expires_at=expires_at+1"
  ];

  for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "quota-lease-grant-identity-closed-" + reportingMode + "-" + suffix,
      20_000,
      10_000,
      reportingMode
    );

    const before = await database.prepare(
      "SELECT id, subscription_id, assignment_id, worker_id, granted_bytes, idempotency_key, issued_at, expires_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      id: string; subscription_id: string; assignment_id: string; worker_id: string;
      granted_bytes: number; idempotency_key: string; issued_at: number; expires_at: number;
    }>();
    if (!before) throw new Error("Lease fixture was not created");

    const closedAt = before.issued_at + 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();

    const selectIdentity = () => database.prepare(
      "SELECT id, subscription_id, assignment_id, worker_id, granted_bytes, idempotency_key, issued_at, expires_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      id: string; subscription_id: string; assignment_id: string; worker_id: string;
      granted_bytes: number; idempotency_key: string; issued_at: number; expires_at: number;
    }>();

    for (const mutation of mutations) {
      const update = database.prepare(
        `UPDATE quota_leases SET ${mutation} WHERE id=?`
      ).bind(fixture.leaseId);
      await expect(update.run()).rejects.toThrow("quota_lease_grant_identity_is_immutable");
      expect(await selectIdentity()).toEqual(before);
    }

    const state = await database.prepare(
      "SELECT status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ status: string; closed_at: number }>();
    expect(state).toEqual({ status: "revoked", closed_at: closedAt });

    const accounting = await database.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id=?"
    ).bind(fixture.subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>();
    expect(accounting).toEqual({ used_bytes: 0, reserved_bytes: 10_000 });
  }
});



it("keeps the first quota Lease closure timestamp immutable in both accounting modes", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;

  for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "quota-lease-closed-at-immutable-" + reportingMode + "-" + suffix,
      20_000,
      10_000,
      reportingMode
    );

    const lease = await database.prepare(
      "SELECT issued_at, status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number; status: string; closed_at: number | null;
    }>();
    if (!lease) throw new Error("Lease fixture was not created");

    const closedAt = lease.issued_at + 1;
    await database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(closedAt, fixture.leaseId).run();

    for (const mutation of ["closed_at=closed_at+1", "closed_at=NULL"]) {
      const update = database.prepare(
        `UPDATE quota_leases SET ${mutation} WHERE id=?`
      ).bind(fixture.leaseId);
      await expect(update.run()).rejects.toThrow("quota_lease_closed_at_is_immutable");
    }

    const state = await database.prepare(
      "SELECT status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ status: string; closed_at: number }>();
    expect(state).toEqual({ status: "revoked", closed_at: closedAt });

    const accounting = await database.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id=?"
    ).bind(fixture.subscriptionId).first<{ used_bytes: number; reserved_bytes: number }>();
    expect(accounting).toEqual({ used_bytes: 0, reserved_bytes: 10_000 });
  }
});


it("rejects a closure timestamp while a quota Lease remains active in both accounting modes", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;

  for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "quota-lease-close-timestamp-open-" + reportingMode + "-" + suffix,
      20_000,
      10_000,
      reportingMode
    );

    const before = await database.prepare(
      "SELECT status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      status: string; closed_at: number | null;
    }>();
    expect(before).toEqual({ status: "active", closed_at: null });

    const setClosureTime = database.prepare(
      "UPDATE quota_leases SET closed_at=? WHERE id=?"
    ).bind(1_800_000_000_001, fixture.leaseId);
    await expect(setClosureTime.run()).rejects.toThrow(
      "quota_lease_close_timestamp_requires_closed_state"
    );

    const after = await database.prepare(
      "SELECT status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      status: string; closed_at: number | null;
    }>();
    expect(after).toEqual({ status: "active", closed_at: null });

    const accounting = await database.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number;
    }>();
    expect(accounting).toEqual({ used_bytes: 0, reserved_bytes: 10_000 });
  }
});

it("rejects quota Lease closure timestamps before issuance in both accounting modes", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;

  for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "quota-lease-closed-at-before-issued-" + reportingMode + "-" + suffix,
      20_000,
      10_000,
      reportingMode
    );

    const lease = await database.prepare(
      "SELECT issued_at, status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number; status: string; closed_at: number | null;
    }>();
    if (!lease) throw new Error("Lease fixture was not created");
    expect(lease.status).toBe("active");
    expect(lease.closed_at).toBeNull();

    const closeBeforeIssue = database.prepare(
      "UPDATE quota_leases SET status='revoked', closed_at=? WHERE id=?"
    ).bind(lease.issued_at - 1, fixture.leaseId);
    await expect(closeBeforeIssue.run()).rejects.toThrow(
      "quota_lease_closed_at_before_issued_at"
    );

    const after = await database.prepare(
      "SELECT status, closed_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      status: string; closed_at: number | null;
    }>();
    expect(after).toEqual({ status: "active", closed_at: null });

    const accounting = await database.prepare(
      "SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number;
    }>();
    expect(accounting).toEqual({ used_bytes: 0, reserved_bytes: 10_000 });
  }
});


it("enforces Stream receipt chronology before D1 can close an exhausted Lease", async () => {
  const database = env.PRODUCTION_MIGRATION_DB;

  for (const invalidOrder of [
    { label: "receipt before issuance", observedOffset: 0, receivedOffset: -1 },
    { label: "receipt before observation", observedOffset: 1, receivedOffset: 0 }
  ]) {
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "usage-receipt-order-" + invalidOrder.label.replaceAll(" ", "-") + "-" + suffix
    );
    const value = fixtureReport(fixture, suffix);
    const lease = await database.prepare(
      "SELECT issued_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ issued_at: number }>();
    if (!lease) throw new Error("Lease fixture was not created");

    const internalId = "usage_" + suffix;
    const insert = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 4_000, 6_000, 10_000, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId, value.batchId, value.subscriptionId, value.assignmentId,
      value.workerId, value.leaseId, value.sequenceNumber,
      lease.issued_at + invalidOrder.observedOffset,
      lease.issued_at + invalidOrder.receivedOffset,
      value.idempotencyKey, "9".repeat(64), value.sourceInstanceId, value.measurementEpoch
    );
    const validate = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insert, validate])).rejects.toThrow(
      "usage_batch_receipt_before_observation_or_lease_issuance"
    );

    const state = await database.prepare(
      "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
    ).bind(fixture.subscriptionId).first<{
      used_bytes: number; reserved_bytes: number; status: string;
      closed_at: number | null; consumed_reported_bytes: number;
      remaining_bytes: number; batch_count: number;
    }>();
    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 10_000,
      status: "active",
      closed_at: null,
      consumed_reported_bytes: 0,
      remaining_bytes: 10_000,
      batch_count: 0
    });
  }

  const suffix = crypto.randomUUID();
  const fixture = await seedUsageFixture(database, "usage-receipt-order-equality-" + suffix);
  const value = fixtureReport(fixture, suffix);
  const lease = await database.prepare(
    "SELECT issued_at FROM quota_leases WHERE id=?"
  ).bind(fixture.leaseId).first<{ issued_at: number }>();
  if (!lease) throw new Error("Lease fixture was not created");

  const internalId = "usage_" + suffix;
  const insert = database.prepare(`
    INSERT INTO usage_batches (
      id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
      sequence_number, bytes_up, bytes_down, billable_bytes,
      observed_at, received_at, idempotency_key, payload_hash,
      integrity_status, source_instance_id, measurement_epoch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 4_000, 6_000, 10_000, ?, ?, ?, ?, 'received', ?, ?)
  `).bind(
    internalId, value.batchId, value.subscriptionId, value.assignmentId,
    value.workerId, value.leaseId, value.sequenceNumber,
    lease.issued_at, lease.issued_at,
    value.idempotencyKey, "8".repeat(64), value.sourceInstanceId, value.measurementEpoch
  );
  const validate = database.prepare(
    "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
  ).bind(internalId);

  await expect(database.batch([insert, validate])).resolves.toHaveLength(2);

  const state = await database.prepare(
    "SELECT s.used_bytes, s.reserved_bytes, l.status, l.closed_at, l.consumed_reported_bytes, l.remaining_bytes, (SELECT COUNT(*) FROM usage_batches WHERE lease_id=l.id) AS batch_count FROM subscriptions s JOIN quota_leases l ON l.subscription_id=s.id WHERE s.id=?"
  ).bind(fixture.subscriptionId).first<{
    used_bytes: number; reserved_bytes: number; status: string;
    closed_at: number | null; consumed_reported_bytes: number;
    remaining_bytes: number; batch_count: number;
  }>();
  expect(state).toEqual({
    used_bytes: 10_000,
    reserved_bytes: 0,
    status: "exhausted",
    closed_at: lease.issued_at,
    consumed_reported_bytes: 10_000,
    remaining_bytes: 0,
    batch_count: 1
  });
});


describe("Stream final watermark receipt chronology at the D1 boundary", () => {
  it("rejects a final watermark received before observation or Lease issuance", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const invalidOrders = [
      { label: "receipt before Lease issuance", observedOffset: 0, receivedOffset: -1 },
      { label: "receipt before observation", observedOffset: 1, receivedOffset: 0 }
    ];

    for (const invalidOrder of invalidOrders) {
      const suffix = crypto.randomUUID();
      const fixture = await seedUsageFixture(
        database,
        "stream-final-receipt-order-" + invalidOrder.label.replaceAll(" ", "-") + "-" + suffix
      );
      const lease = await database.prepare(
        "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
      ).bind(fixture.leaseId).first<{ issued_at: number; session_id: string }>();
      if (!lease) throw new Error("Lease fixture was not created");

      const insert = database.prepare(`
        INSERT INTO quota_stream_finalizations (
          id, lease_id, subscription_id, assignment_id, worker_id,
          session_id, source_instance_id, measurement_epoch,
          final_sequence_number, final_bytes_up, final_bytes_down,
          final_reported_bytes, observed_at, received_at, payload_hash,
          signature_key_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, -1, 0, 0, 0, ?, ?, ?, 1)
      `).bind(
        "stream-final-" + suffix,
        fixture.leaseId,
        fixture.subscriptionId,
        fixture.assignmentId,
        fixture.workerId,
        lease.session_id,
        fixture.sourceInstanceId,
        fixture.measurementEpoch,
        lease.issued_at + invalidOrder.observedOffset,
        lease.issued_at + invalidOrder.receivedOffset,
        "a".repeat(64)
      );

      await expect(database.batch([insert])).rejects.toThrow(
        "stream_finalization_receipt_before_observation_or_lease_issuance"
      );

      const state = await database.prepare(`
        SELECT s.used_bytes, s.reserved_bytes, l.reporting_state,
               l.reservation_state, l.reservation_held_bytes, l.remaining_bytes,
               (SELECT COUNT(*) FROM quota_stream_finalizations f
                 WHERE f.lease_id=l.id) AS finalization_count
          FROM subscriptions s
          JOIN quota_leases l ON l.subscription_id=s.id
         WHERE s.id=?
      `).bind(fixture.subscriptionId).first<{
        used_bytes: number;
        reserved_bytes: number;
        reporting_state: string;
        reservation_state: string;
        reservation_held_bytes: number;
        remaining_bytes: number;
        finalization_count: number;
      }>();

      expect(state).toEqual({
        used_bytes: 0,
        reserved_bytes: 10_000,
        reporting_state: "pending",
        reservation_state: "held",
        reservation_held_bytes: 10_000,
        remaining_bytes: 10_000,
        finalization_count: 0
      });
    }
  });

  it("accepts a final watermark when receipt equals observation and Lease issuance", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(database, "stream-final-receipt-equality-" + suffix);
    const lease = await database.prepare(
      "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{ issued_at: number; session_id: string }>();
    if (!lease) throw new Error("Lease fixture was not created");

    const insert = database.prepare(`
      INSERT INTO quota_stream_finalizations (
        id, lease_id, subscription_id, assignment_id, worker_id,
        session_id, source_instance_id, measurement_epoch,
        final_sequence_number, final_bytes_up, final_bytes_down,
        final_reported_bytes, observed_at, received_at, payload_hash,
        signature_key_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, -1, 0, 0, 0, ?, ?, ?, 1)
    `).bind(
      "stream-final-" + suffix,
      fixture.leaseId,
      fixture.subscriptionId,
      fixture.assignmentId,
      fixture.workerId,
      lease.session_id,
      fixture.sourceInstanceId,
      fixture.measurementEpoch,
      lease.issued_at,
      lease.issued_at,
      "b".repeat(64)
    );

    await expect(database.batch([insert])).resolves.toHaveLength(1);

    const state = await database.prepare(`
      SELECT s.used_bytes, s.reserved_bytes, l.reporting_state,
             l.reservation_state, l.reservation_held_bytes,
             l.reservation_released_at, l.remaining_bytes,
             f.status AS finalization_status, f.processed_at
        FROM subscriptions s
        JOIN quota_leases l ON l.subscription_id=s.id
        JOIN quota_stream_finalizations f ON f.lease_id=l.id
       WHERE s.id=?
    `).bind(fixture.subscriptionId).first<{
      used_bytes: number;
      reserved_bytes: number;
      reporting_state: string;
      reservation_state: string;
      reservation_held_bytes: number;
      reservation_released_at: number;
      remaining_bytes: number;
      finalization_status: string;
      processed_at: number;
    }>();

    expect(state).toEqual({
      used_bytes: 0,
      reserved_bytes: 0,
      reporting_state: "finalized",
      reservation_state: "released",
      reservation_held_bytes: 0,
      reservation_released_at: lease.issued_at,
      remaining_bytes: 0,
      finalization_status: "applied",
      processed_at: lease.issued_at
    });
  });
});

describe("quota Lease finalization evidence guard", () => {
  it("rejects direct finalization without mode-specific durable evidence", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;

    for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
      const suffix = crypto.randomUUID();
      const fixture = await seedUsageFixture(
        database,
        "lease-finalization-without-evidence-" + reportingMode + "-" + suffix,
        20_000,
        10_000,
        reportingMode
      );

      const update = database.prepare(
        "UPDATE quota_leases SET reporting_state='finalized' WHERE id=?"
      ).bind(fixture.leaseId);

      await expect(update.run()).rejects.toThrow(
        reportingMode === "data_plane_stream"
          ? "stream_lease_finalization_requires_final_watermark"
          : "quota_do_lease_finalization_requires_settlement"
      );

      const state = await database.prepare(`
        SELECT l.reporting_state, l.reservation_state,
               l.reservation_held_bytes, s.used_bytes, s.reserved_bytes
          FROM quota_leases l
          JOIN subscriptions s ON s.id=l.subscription_id
         WHERE l.id=?
      `).bind(fixture.leaseId).first<{
        reporting_state: string;
        reservation_state: string;
        reservation_held_bytes: number;
        used_bytes: number;
        reserved_bytes: number;
      }>();

      expect(state).toEqual({
        reporting_state: "pending",
        reservation_state: "held",
        reservation_held_bytes: 10_000,
        used_bytes: 0,
        reserved_bytes: 10_000
      });
    }
  });

  it("still permits DO-final settlement to finalize and release its reservation", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "lease-finalization-valid-do-settlement-" + suffix,
      20_000,
      10_000,
      "quota_do_final"
    );
    const lease = await database.prepare(
      "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number;
      session_id: string;
    }>();
    if (!lease) throw new Error("DO-final Lease fixture was not created");

    const inboxId = "settlement-inbox-" + suffix;
    const payloadHash = "d".repeat(64);
    const receivedAt = lease.issued_at + 3;

    await database.batch([
      database.prepare(`
        INSERT INTO quota_event_inbox (
          id, ledger_id, event_id, event_type, schema_version,
          subscription_id, aggregate_id, idempotency_key,
          payload_hash, payload_json, status, received_at
        ) VALUES (?, ?, 1, 'quota.grant.settled', 2, ?, ?, ?, ?, '{}', 'received', ?)
      `).bind(
        inboxId,
        "settlement-ledger-" + suffix,
        fixture.subscriptionId,
        fixture.leaseId,
        "settlement-idempotency-" + suffix,
        payloadHash,
        receivedAt
      ),
      database.prepare(`
        INSERT INTO quota_grant_settlements (
          grant_id, inbox_id, subscription_id, assignment_id, worker_id,
          session_id, source_instance_id, measurement_epoch, report_id,
          bytes_up, bytes_down, reported_bytes, observed_at, settled_at,
          received_at, payload_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 400, 600, 1000, ?, ?, ?, ?)
      `).bind(
        fixture.leaseId,
        inboxId,
        fixture.subscriptionId,
        fixture.assignmentId,
        fixture.workerId,
        lease.session_id,
        fixture.sourceInstanceId,
        fixture.measurementEpoch,
        "settlement-report-" + suffix,
        lease.issued_at + 1,
        lease.issued_at + 2,
        receivedAt,
        payloadHash
      )
    ]);

    const state = await database.prepare(`
      SELECT l.reporting_state, l.reservation_state,
             l.reservation_held_bytes, l.remaining_bytes,
             s.used_bytes, s.reserved_bytes
        FROM quota_leases l
        JOIN subscriptions s ON s.id=l.subscription_id
       WHERE l.id=?
    `).bind(fixture.leaseId).first<{
      reporting_state: string;
      reservation_state: string;
      reservation_held_bytes: number;
      remaining_bytes: number;
      used_bytes: number;
      reserved_bytes: number;
    }>();

    expect(state).toEqual({
      reporting_state: "finalized",
      reservation_state: "released",
      reservation_held_bytes: 0,
      remaining_bytes: 0,
      used_bytes: 1_000,
      reserved_bytes: 0
    });
  });
});


describe("quota Lease quarantine evidence guard", () => {
  it("rejects quarantine without durable Lease evidence in both accounting modes while preserving uncertainty", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;

    for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
      const suffix = crypto.randomUUID();
      const fixture = await seedUsageFixture(
        database,
        "lease-quarantine-without-evidence-" + reportingMode + "-" + suffix,
        20_000,
        10_000,
        reportingMode
      );

      const quarantinePending = database.prepare(
        "UPDATE quota_leases SET reporting_state='quarantined' WHERE id=?"
      ).bind(fixture.leaseId);
      const expectedQuarantineError = reportingMode === "data_plane_stream"
        ? "stream_lease_quarantine_requires_durable_evidence"
        : "quota_lease_quarantine_requires_durable_evidence";
      await expect(quarantinePending.run()).rejects.toThrow(expectedQuarantineError);

      await database.prepare(
        "UPDATE quota_leases SET reporting_state='uncertain' WHERE id=?"
      ).bind(fixture.leaseId).run();

      const quarantineUncertain = database.prepare(
        "UPDATE quota_leases SET reporting_state='quarantined' WHERE id=?"
      ).bind(fixture.leaseId);
      await expect(quarantineUncertain.run()).rejects.toThrow(expectedQuarantineError);

      const state = await database.prepare(`
        SELECT l.reporting_state, l.reservation_state,
               l.reservation_held_bytes, l.consumed_reported_bytes,
               l.remaining_bytes, s.used_bytes, s.reserved_bytes
          FROM quota_leases l
          JOIN subscriptions s ON s.id=l.subscription_id
         WHERE l.id=?
      `).bind(fixture.leaseId).first<{
        reporting_state: string;
        reservation_state: string;
        reservation_held_bytes: number;
        consumed_reported_bytes: number;
        remaining_bytes: number;
        used_bytes: number;
        reserved_bytes: number;
      }>();

      expect(state).toEqual({
        reporting_state: "uncertain",
        reservation_state: "held",
        reservation_held_bytes: 10_000,
        consumed_reported_bytes: 0,
        remaining_bytes: 10_000,
        used_bytes: 0,
        reserved_bytes: 10_000
      });
    }
  });
});


describe("quota Lease reservation release timestamp guard", () => {
  it("rejects a premature DO-final release timestamp and freezes the settled timestamp", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "lease-release-timestamp-" + suffix,
      20_000,
      10_000,
      "quota_do_final"
    );
    const lease = await database.prepare(
      "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number;
      session_id: string;
    }>();
    if (!lease) throw new Error("DO-final Lease fixture was not created");

    const prematureTimestamp = database.prepare(
      "UPDATE quota_leases SET reservation_released_at=? WHERE id=?"
    ).bind(lease.issued_at + 1, fixture.leaseId);
    await expect(prematureTimestamp.run()).rejects.toThrow(
      "quota_do_lease_reservation_released_at_requires_settlement"
    );

    const beforeSettlement = await database.prepare(
      "SELECT reservation_state, reservation_released_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      reservation_state: string;
      reservation_released_at: number | null;
    }>();
    expect(beforeSettlement).toEqual({
      reservation_state: "held",
      reservation_released_at: null
    });

    const inboxId = "release-timestamp-inbox-" + suffix;
    const payloadHash = "e".repeat(64);
    const settledAt = lease.issued_at + 2;
    const receivedAt = lease.issued_at + 3;

    await database.batch([
      database.prepare(`
        INSERT INTO quota_event_inbox (
          id, ledger_id, event_id, event_type, schema_version,
          subscription_id, aggregate_id, idempotency_key,
          payload_hash, payload_json, status, received_at
        ) VALUES (?, ?, 1, 'quota.grant.settled', 2, ?, ?, ?, ?, '{}', 'received', ?)
      `).bind(
        inboxId,
        "release-timestamp-ledger-" + suffix,
        fixture.subscriptionId,
        fixture.leaseId,
        "release-timestamp-idempotency-" + suffix,
        payloadHash,
        receivedAt
      ),
      database.prepare(`
        INSERT INTO quota_grant_settlements (
          grant_id, inbox_id, subscription_id, assignment_id, worker_id,
          session_id, source_instance_id, measurement_epoch, report_id,
          bytes_up, bytes_down, reported_bytes, observed_at, settled_at,
          received_at, payload_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 400, 600, 1000, ?, ?, ?, ?)
      `).bind(
        fixture.leaseId,
        inboxId,
        fixture.subscriptionId,
        fixture.assignmentId,
        fixture.workerId,
        lease.session_id,
        fixture.sourceInstanceId,
        fixture.measurementEpoch,
        "release-timestamp-report-" + suffix,
        lease.issued_at + 1,
        settledAt,
        receivedAt,
        payloadHash
      )
    ]);

    const rewrite = database.prepare(
      "UPDATE quota_leases SET reservation_released_at=? WHERE id=?"
    ).bind(settledAt + 1, fixture.leaseId);
    await expect(rewrite.run()).rejects.toThrow(
      "quota_lease_reservation_released_at_is_immutable"
    );

    const clear = database.prepare(
      "UPDATE quota_leases SET reservation_released_at=NULL WHERE id=?"
    ).bind(fixture.leaseId);
    await expect(clear.run()).rejects.toThrow(
      "quota_lease_reservation_released_at_is_immutable"
    );

    const afterSettlement = await database.prepare(`
      SELECT l.reporting_state, l.reservation_state, l.reservation_released_at,
             l.reservation_held_bytes, s.used_bytes, s.reserved_bytes
        FROM quota_leases l
        JOIN subscriptions s ON s.id=l.subscription_id
       WHERE l.id=?
    `).bind(fixture.leaseId).first<{
      reporting_state: string;
      reservation_state: string;
      reservation_released_at: number | null;
      reservation_held_bytes: number;
      used_bytes: number;
      reserved_bytes: number;
    }>();
    expect(afterSettlement).toEqual({
      reporting_state: "finalized",
      reservation_state: "released",
      reservation_released_at: settledAt,
      reservation_held_bytes: 0,
      used_bytes: 1_000,
      reserved_bytes: 0
    });
  });

  it("rejects a non-null reservation release timestamp on a new accounting Lease in both modes", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;

    for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
      const suffix = crypto.randomUUID();
      await expect(seedUsageFixture(
        database,
        "lease-release-timestamp-insert-" + reportingMode + "-" + suffix,
        20_000,
        10_000,
        reportingMode,
        1_800_000_000_001
      )).rejects.toThrow(
        "quota_lease_reservation_released_at_must_start_null"
      );
    }
  });

  it("freezes the Stream final-watermark reservation release timestamp", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "stream-release-timestamp-" + suffix
    );
    const lease = await database.prepare(
      "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number;
      session_id: string;
    }>();
    if (!lease) throw new Error("Stream Lease fixture was not created");

    const receivedAt = lease.issued_at;
    await database.prepare(`
      INSERT INTO quota_stream_finalizations (
        id, lease_id, subscription_id, assignment_id, worker_id,
        session_id, source_instance_id, measurement_epoch,
        final_sequence_number, final_bytes_up, final_bytes_down,
        final_reported_bytes, observed_at, received_at, payload_hash,
        signature_key_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, -1, 0, 0, 0, ?, ?, ?, 1)
    `).bind(
      "stream-release-final-" + suffix,
      fixture.leaseId,
      fixture.subscriptionId,
      fixture.assignmentId,
      fixture.workerId,
      lease.session_id,
      fixture.sourceInstanceId,
      fixture.measurementEpoch,
      lease.issued_at,
      receivedAt,
      "f".repeat(64)
    ).run();

    const rewrite = database.prepare(
      "UPDATE quota_leases SET reservation_released_at=? WHERE id=?"
    ).bind(receivedAt + 1, fixture.leaseId);
    await expect(rewrite.run()).rejects.toThrow(
      "quota_lease_reservation_released_at_is_immutable"
    );

    const clear = database.prepare(
      "UPDATE quota_leases SET reservation_released_at=NULL WHERE id=?"
    ).bind(fixture.leaseId);
    await expect(clear.run()).rejects.toThrow(
      "quota_lease_reservation_released_at_is_immutable"
    );

    const state = await database.prepare(`
      SELECT l.reporting_state, l.reservation_state, l.reservation_released_at,
             l.reservation_held_bytes, s.used_bytes, s.reserved_bytes
        FROM quota_leases l
        JOIN subscriptions s ON s.id=l.subscription_id
       WHERE l.id=?
    `).bind(fixture.leaseId).first<{
      reporting_state: string;
      reservation_state: string;
      reservation_released_at: number | null;
      reservation_held_bytes: number;
      used_bytes: number;
      reserved_bytes: number;
    }>();

    expect(state).toEqual({
      reporting_state: "finalized",
      reservation_state: "released",
      reservation_released_at: receivedAt,
      reservation_held_bytes: 0,
      used_bytes: 0,
      reserved_bytes: 0
    });
  });
});


describe("quota reservation release ledger evidence guard", () => {
  it("rejects forged release ledger rows without matching durable evidence", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;

    for (const reportingMode of ["data_plane_stream", "quota_do_final"] as const) {
      const suffix = crypto.randomUUID();
      const fixture = await seedUsageFixture(
        database,
        "forged-release-ledger-" + reportingMode + "-" + suffix,
        20_000,
        10_000,
        reportingMode
      );
      const reasons = reportingMode === "data_plane_stream"
        ? ["stream_final_watermark", "quota_do_settlement_unused", "expiry_after_cutoff", "operator_reconciliation"]
        : ["quota_do_settlement_unused", "stream_final_watermark", "expiry_after_cutoff", "operator_reconciliation"];

      for (const reason of reasons) {
        await expect(database.prepare(`
          INSERT INTO quota_reservation_releases (
            id, lease_id, subscription_id, released_bytes,
            reason, source_event_key, released_at
          ) VALUES (?, ?, ?, 123, ?, ?, ?)
        `).bind(
          "forged-release-" + reason + "-" + suffix,
          fixture.leaseId,
          fixture.subscriptionId,
          reason,
          "forged-source-" + reason + "-" + suffix,
          1_800_000_000_010
        ).run()).rejects.toThrow(
          "quota_reservation_release_requires_matching_durable_evidence"
        );
      }
    }
  });
});


describe("quota DO settlement inbox aggregate binding", () => {
  it("rejects settlement evidence whose inbox aggregate belongs to another grant", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "do-settlement-wrong-inbox-aggregate-" + suffix,
      20_000,
      10_000,
      "quota_do_final"
    );
    const lease = await database.prepare(
      "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number;
      session_id: string;
    }>();
    if (!lease) throw new Error("DO-final Lease fixture was not created");

    const inboxId = "wrong-aggregate-inbox-" + suffix;
    const payloadHash = "9".repeat(64);
    const receivedAt = lease.issued_at + 3;

    await database.prepare(`
      INSERT INTO quota_event_inbox (
        id, ledger_id, event_id, event_type, schema_version,
        subscription_id, aggregate_id, idempotency_key,
        payload_hash, payload_json, status, received_at
      ) VALUES (?, ?, 1, 'quota.grant.settled', 2, ?, ?, ?, ?, '{}', 'received', ?)
    `).bind(
      inboxId,
      "wrong-aggregate-ledger-" + suffix,
      fixture.subscriptionId,
      "different-grant-" + suffix,
      "wrong-aggregate-idempotency-" + suffix,
      payloadHash,
      receivedAt
    ).run();

    await expect(database.prepare(`
      INSERT INTO quota_grant_settlements (
        grant_id, inbox_id, subscription_id, assignment_id, worker_id,
        session_id, source_instance_id, measurement_epoch, report_id,
        bytes_up, bytes_down, reported_bytes, observed_at, settled_at,
        received_at, payload_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 400, 600, 1000, ?, ?, ?, ?)
    `).bind(
      fixture.leaseId,
      inboxId,
      fixture.subscriptionId,
      fixture.assignmentId,
      fixture.workerId,
      lease.session_id,
      fixture.sourceInstanceId,
      fixture.measurementEpoch,
      "wrong-aggregate-report-" + suffix,
      lease.issued_at + 1,
      lease.issued_at + 2,
      receivedAt,
      payloadHash
    ).run()).rejects.toThrow(
      "quota_do_settlement_identity_or_window_mismatch"
    );

    const state = await database.prepare(`
      SELECT l.reporting_state, l.reservation_state,
             l.reservation_held_bytes, s.reserved_bytes,
             (SELECT COUNT(*) FROM quota_grant_settlements
               WHERE grant_id=l.id) AS settlement_count,
             (SELECT COUNT(*) FROM quota_reservation_releases
               WHERE lease_id=l.id) AS release_count
        FROM quota_leases l
        JOIN subscriptions s ON s.id=l.subscription_id
       WHERE l.id=?
    `).bind(fixture.leaseId).first<{
      reporting_state: string;
      reservation_state: string;
      reservation_held_bytes: number;
      reserved_bytes: number;
      settlement_count: number;
      release_count: number;
    }>();

    expect(state).toEqual({
      reporting_state: "pending",
      reservation_state: "held",
      reservation_held_bytes: 10_000,
      reserved_bytes: 10_000,
      settlement_count: 0,
      release_count: 0
    });
  });
});


describe("quota DO settlement inbox receipt-time binding", () => {
  it("rejects a settlement that claims an earlier receipt time than its durable inbox event", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "do-settlement-wrong-inbox-received-at-" + suffix,
      20_000,
      10_000,
      "quota_do_final"
    );
    const lease = await database.prepare(
      "SELECT issued_at, session_id, reporting_cutoff_at FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number;
      session_id: string;
      reporting_cutoff_at: number;
    }>();
    if (!lease) throw new Error("DO-final Lease fixture was not created");

    const inboxId = "wrong-received-at-inbox-" + suffix;
    const payloadHash = "8".repeat(64);
    const claimedReceivedAt = lease.reporting_cutoff_at;
    const actualInboxReceivedAt = claimedReceivedAt + 1;

    await database.prepare(`
      INSERT INTO quota_event_inbox (
        id, ledger_id, event_id, event_type, schema_version,
        subscription_id, aggregate_id, idempotency_key,
        payload_hash, payload_json, status, received_at
      ) VALUES (?, ?, 1, 'quota.grant.settled', 2, ?, ?, ?, ?, '{}', 'received', ?)
    `).bind(
      inboxId,
      "wrong-received-at-ledger-" + suffix,
      fixture.subscriptionId,
      fixture.leaseId,
      "wrong-received-at-idempotency-" + suffix,
      payloadHash,
      actualInboxReceivedAt
    ).run();

    await expect(database.prepare(`
      INSERT INTO quota_grant_settlements (
        grant_id, inbox_id, subscription_id, assignment_id, worker_id,
        session_id, source_instance_id, measurement_epoch, report_id,
        bytes_up, bytes_down, reported_bytes, observed_at, settled_at,
        received_at, payload_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 400, 600, 1000, ?, ?, ?, ?)
    `).bind(
      fixture.leaseId,
      inboxId,
      fixture.subscriptionId,
      fixture.assignmentId,
      fixture.workerId,
      lease.session_id,
      fixture.sourceInstanceId,
      fixture.measurementEpoch,
      "wrong-received-at-report-" + suffix,
      lease.issued_at + 1,
      lease.issued_at + 2,
      claimedReceivedAt,
      payloadHash
    ).run()).rejects.toThrow(
      "quota_do_settlement_identity_or_window_mismatch"
    );

    const state = await database.prepare(`
      SELECT l.reporting_state, l.reservation_state,
             l.reservation_held_bytes, s.reserved_bytes,
             (SELECT COUNT(*) FROM quota_grant_settlements
               WHERE grant_id=l.id) AS settlement_count,
             (SELECT COUNT(*) FROM quota_reservation_releases
               WHERE lease_id=l.id) AS release_count
        FROM quota_leases l
        JOIN subscriptions s ON s.id=l.subscription_id
       WHERE l.id=?
    `).bind(fixture.leaseId).first<{
      reporting_state: string;
      reservation_state: string;
      reservation_held_bytes: number;
      reserved_bytes: number;
      settlement_count: number;
      release_count: number;
    }>();

    expect(state).toEqual({
      reporting_state: "pending",
      reservation_state: "held",
      reservation_held_bytes: 10_000,
      reserved_bytes: 10_000,
      settlement_count: 0,
      release_count: 0
    });
  });
});


describe("Stream final watermark receipt follows all accepted Usage receipts", () => {
  it("rejects a final watermark received before the last validated Usage batch", async () => {
    const database = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const fixture = await seedUsageFixture(
      database,
      "stream-watermark-before-usage-receipt-" + suffix
    );
    const value = fixtureReport(fixture, suffix);
    const lease = await database.prepare(
      "SELECT issued_at, session_id FROM quota_leases WHERE id=?"
    ).bind(fixture.leaseId).first<{
      issued_at: number;
      session_id: string;
    }>();
    if (!lease) throw new Error("Stream Lease fixture was not created");

    value.sequenceNumber = 0;
    value.observedAt = lease.issued_at + 10;
    const usageReceivedAt = lease.issued_at + 100;
    const finalizationReceivedAt = lease.issued_at + 99;
    const internalId = "usage-" + suffix;

    const insertUsage = database.prepare(`
      INSERT INTO usage_batches (
        id, batch_id, subscription_id, assignment_id, worker_id, lease_id,
        sequence_number, bytes_up, bytes_down, billable_bytes,
        observed_at, received_at, idempotency_key, payload_hash,
        integrity_status, source_instance_id, measurement_epoch
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, 'received', ?, ?)
    `).bind(
      internalId,
      value.batchId,
      value.subscriptionId,
      value.assignmentId,
      value.workerId,
      value.leaseId,
      value.bytesUp,
      value.bytesDown,
      value.bytesUp + value.bytesDown,
      value.observedAt,
      usageReceivedAt,
      value.idempotencyKey,
      "7".repeat(64),
      value.sourceInstanceId,
      value.measurementEpoch
    );
    const validateUsage = database.prepare(
      "UPDATE usage_batches SET integrity_status='validated' WHERE id=? AND integrity_status='received'"
    ).bind(internalId);

    await expect(database.batch([insertUsage, validateUsage])).resolves.toHaveLength(2);

    const insertFinalization = database.prepare(`
      INSERT INTO quota_stream_finalizations (
        id, lease_id, subscription_id, assignment_id, worker_id,
        session_id, source_instance_id, measurement_epoch,
        final_sequence_number, final_bytes_up, final_bytes_down,
        final_reported_bytes, observed_at, received_at, payload_hash,
        signature_key_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 1)
    `).bind(
      "stream-final-before-usage-receipt-" + suffix,
      fixture.leaseId,
      fixture.subscriptionId,
      fixture.assignmentId,
      fixture.workerId,
      lease.session_id,
      fixture.sourceInstanceId,
      fixture.measurementEpoch,
      value.bytesUp,
      value.bytesDown,
      value.bytesUp + value.bytesDown,
      value.observedAt + 1,
      finalizationReceivedAt,
      "6".repeat(64)
    );

    await expect(insertFinalization.run()).rejects.toThrow(
      "stream_final_watermark_incomplete_or_mismatched"
    );

    const state = await database.prepare(`
      SELECT l.reporting_state, l.reservation_state,
             l.reservation_held_bytes, s.used_bytes, s.reserved_bytes,
             (SELECT COUNT(*) FROM quota_stream_finalizations f
               WHERE f.lease_id=l.id) AS finalization_count
        FROM quota_leases l
        JOIN subscriptions s ON s.id=l.subscription_id
       WHERE l.id=?
    `).bind(fixture.leaseId).first<{
      reporting_state: string;
      reservation_state: string;
      reservation_held_bytes: number;
      used_bytes: number;
      reserved_bytes: number;
      finalization_count: number;
    }>();

    expect(state).toEqual({
      reporting_state: "pending",
      reservation_state: "held",
      reservation_held_bytes: 5_400,
      used_bytes: 4_600,
      reserved_bytes: 5_400,
      finalization_count: 0
    });
  });
});
