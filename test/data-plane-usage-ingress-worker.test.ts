import { describe, expect, it } from "vitest";
import dataPlaneUsageIngressWorker from "../src/internal/data-plane-usage-ingress-worker";
import { buildDataPlaneUsageSignatureMessage } from "../src/services/data-plane-usage-ed25519-signature";

function unexpectedD1(): D1Database {
  return {
    prepare() {
      throw new Error("D1 must not be accessed for rejected ingress requests");
    }
  } as unknown as D1Database;
}

function pinnedKeyD1(now: number) {
  const calls: string[] = [];
  let batchCalls = 0;
  const database = {
    prepare(sql: string) {
      calls.push(sql);
      return {
        bind(..._values: unknown[]) {
          return {
            async first() {
              return {
                lease_id: "lease-ingress-0001",
                source_instance_id: "source-ingress-0001",
                report_source_instance_id: "source-ingress-0001",
                key_id: "key-ingress-0001",
                key_version: 1,
                public_key_raw: new Uint8Array(32).buffer,
                algorithm: "Ed25519",
                source_status: "active",
                key_status: "active",
                verify_until: null,
                reporting_mode: "data_plane_stream",
                reporting_state: "pending",
                reservation_state: "held",
                lease_status: "active",
                issued_at: now - 1_000,
                expires_at: now + 1_000,
                closed_at: null,
                reporting_cutoff_at: now + 2_000
              };
            }
          };
        }
      };
    },
    async batch(statements: unknown[]) {
      batchCalls += 1;
      return statements.map(() => ({ success: true, meta: { changes: 1 } }));
    }
  };
  return {
    database: database as unknown as D1Database,
    calls,
    get batchCalls() { return batchCalls; }
  };
}

describe("dedicated Data Plane Usage ingress Worker", () => {
  it("fails closed when its D1 binding is absent", async () => {
    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": "ed25519=" + "A".repeat(86)
        },
        body: "{}"
      }),
      {}
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: "service_unavailable" });
  });

  it("does not handle paths outside the Usage ingress endpoint, even with D1 bound", async () => {
    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/health"),
      { DB: unexpectedD1() }
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("rejects methods other than POST before accessing D1", async () => {
    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/internal/data-plane/usage", {
        method: "GET"
      }),
      { DB: unexpectedD1() }
    );

    expect(response.status).toBe(405);
    await expect(response.json()).resolves.toEqual({ error: "method_not_allowed" });
  });

  it("rejects unsupported media types before accessing D1", async () => {
    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/internal/data-plane/usage", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "not-json"
      }),
      { DB: unexpectedD1() }
    );

    expect(response.status).toBe(415);
    await expect(response.json()).resolves.toEqual({ error: "unsupported_media_type" });
  });

  it("rejects an invalid Ed25519 signature before invoking Usage ingestion", async () => {
    const now = Date.now();
    const report = {
      batchId: "batch-ingress-0001",
      idempotencyKey: "usage:lease-ingress-0001:sequence-0",
      sourceInstanceId: "source-ingress-0001",
      measurementEpoch: "epoch-ingress-0001",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-0001",
      assignmentId: "assignment-ingress-0001",
      workerId: "worker-ingress-0001",
      leaseId: "lease-ingress-0001",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const mock = pinnedKeyD1(now);
    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": "ed25519=!"
        },
        body: JSON.stringify(report)
      }),
      { DB: mock.database }
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(mock.calls).toHaveLength(0);
    expect(mock.batchCalls).toBe(0);
    expect(mock.calls.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
  });
});


function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer as ArrayBuffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

describe("dedicated Data Plane Usage ingress Worker authenticated commit", () => {
  it("accepts a valid Lease-pinned signature and reaches the authoritative D1 batch", async () => {
    const now = Date.now();
    const report = {
      batchId: "batch-ingress-valid-0001",
      idempotencyKey: "usage:lease-ingress-valid-0001:sequence-0",
      sourceInstanceId: "source-ingress-valid-0001",
      measurementEpoch: "epoch-ingress-valid-0001",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-valid-0001",
      assignmentId: "assignment-ingress-valid-0001",
      workerId: "worker-ingress-valid-0001",
      leaseId: "lease-ingress-valid-0001",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const context = {
      sourceInstanceId: report.sourceInstanceId,
      keyId: "key-ingress-valid-0001",
      keyVersion: 1,
      leaseId: report.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
    const signatureBytes = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
    ));
    const signature = "ed25519=" + toBase64Url(signatureBytes);

    const calls: string[] = [];
    let batchCalls = 0;
    const database = {
      prepare(sql: string) {
        calls.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: report.leaseId,
                    source_instance_id: report.sourceInstanceId,
                    report_source_instance_id: report.sourceInstanceId,
                    report_lease_id: report.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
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
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                return null;
              },
              async all() {
                return { results: [] };
              }
            };
          }
        };
      },
      async batch(statements: unknown[]) {
        batchCalls += 1;
        return statements.map(() => ({
          success: true,
          meta: { changes: 1 }
        }));
      }
    };

    const bindings = new Proxy({
      DB: database as unknown as D1Database,
      QUOTA_LEDGER: undefined
    }, {
      get(target, property, receiver) {
        if (property === "QUOTA_LEDGER") {
          throw new Error("Usage ingress must not access the subscription Quota Ledger");
        }
        return Reflect.get(target, property, receiver);
      }
    }) as unknown as Parameters<typeof dataPlaneUsageIngressWorker.fetch>[1];

    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": signature
        },
        body: asArrayBuffer(rawBody)
      }),
      bindings
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      status: "accepted",
      batch_id: report.batchId
    });
    expect(calls.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
    expect(calls.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(true);
    expect(batchCalls).toBe(1);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent idempotency", () => {
  it("commits concurrent identical signed retries exactly once", async () => {
    const now = Date.now();
    const report = {
      batchId: "batch-ingress-race-0001",
      idempotencyKey: "usage:lease-ingress-race-0001:sequence-0",
      sourceInstanceId: "source-ingress-race-0001",
      measurementEpoch: "epoch-ingress-race-0001",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-race-0001",
      assignmentId: "assignment-ingress-race-0001",
      workerId: "worker-ingress-race-0001",
      leaseId: "lease-ingress-race-0001",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const context = {
      sourceInstanceId: report.sourceInstanceId,
      keyId: "key-ingress-race-0001",
      keyVersion: 1,
      leaseId: report.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
    const signatureBytes = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
    ));
    const signature = "ed25519=" + toBase64Url(signatureBytes);

    const canonicalReport = JSON.stringify({
      batchId: report.batchId,
      idempotencyKey: report.idempotencyKey,
      sourceInstanceId: report.sourceInstanceId,
      measurementEpoch: report.measurementEpoch,
      sequenceNumber: report.sequenceNumber,
      subscriptionId: report.subscriptionId,
      assignmentId: report.assignmentId,
      workerId: report.workerId,
      leaseId: report.leaseId,
      bytesUp: report.bytesUp,
      bytesDown: report.bytesDown,
      observedAt: report.observedAt
    });
    const digest = await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(canonicalReport)
    );
    const payloadHash = Array.from(new Uint8Array(digest), byte =>
      byte.toString(16).padStart(2, "0")
    ).join("");

    let existingReads = 0;
    let releaseInitialReads!: () => void;
    const initialReadGate = new Promise<void>(resolve => {
      releaseInitialReads = resolve;
    });
    let batchAttempts = 0;
    let committedBatches = 0;
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: report.leaseId,
                    source_instance_id: report.sourceInstanceId,
                    report_source_instance_id: report.sourceInstanceId,
                    report_lease_id: report.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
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
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                return null;
              },
              async all() {
                existingReads += 1;
                if (existingReads === 2) releaseInitialReads();
                if (existingReads <= 2) {
                  await initialReadGate;
                  return { results: [] };
                }
                return {
                  results: [{
                    batch_id: report.batchId,
                    idempotency_key: report.idempotencyKey,
                    payload_hash: payloadHash,
                    integrity_status: "validated"
                  }]
                };
              }
            };
          }
        };
      },
      async batch(_items: unknown[]) {
        batchAttempts += 1;
        if (batchAttempts === 1) {
          committedBatches += 1;
          return [
            { success: true, meta: { changes: 1 } },
            { success: true, meta: { changes: 1 } }
          ];
        }
        throw new Error("UNIQUE constraint failed: usage_batches.idempotency_key");
      }
    };

    const makeRequest = () => new Request(
      "https://usage-ingress.internal/internal/data-plane/usage",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": signature
        },
        body: asArrayBuffer(rawBody)
      }
    );
    const [firstResponse, secondResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(makeRequest(), {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(makeRequest(), {
        DB: database as unknown as D1Database
      })
    ]);
    const results = await Promise.all([
      firstResponse.json() as Promise<Record<string, string>>,
      secondResponse.json() as Promise<Record<string, string>>
    ]);

    expect([firstResponse.status, secondResponse.status].sort()).toEqual([200, 202]);
    expect(results.map(result => result.status).sort()).toEqual(["accepted", "duplicate"]);
    expect(results.every(result => result.batch_id === report.batchId)).toBe(true);
    expect(batchAttempts).toBe(2);
    expect(committedBatches).toBe(1);
    expect(existingReads).toBe(3);
    expect(statements.filter(sql => sql.includes("INSERT INTO usage_batches"))).toHaveLength(2);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent idempotency conflicts", () => {
  it("rejects a concurrent signed report reusing an idempotency key with a different payload", async () => {
    const now = Date.now();
    const baseReport = {
      batchId: "batch-ingress-conflict-a",
      idempotencyKey: "usage:lease-ingress-conflict:sequence-0",
      sourceInstanceId: "source-ingress-conflict",
      measurementEpoch: "epoch-ingress-conflict",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-conflict",
      assignmentId: "assignment-ingress-conflict",
      workerId: "worker-ingress-conflict",
      leaseId: "lease-ingress-conflict",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const competingReport = {
      ...baseReport,
      batchId: "batch-ingress-conflict-b",
      bytesUp: 101
    };
    const context = {
      sourceInstanceId: baseReport.sourceInstanceId,
      keyId: "key-ingress-conflict",
      keyVersion: 1,
      leaseId: baseReport.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);

    async function signedRequest(report: typeof baseReport): Promise<Request> {
      const rawBody = new TextEncoder().encode(JSON.stringify(report));
      const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
      ));
      return new Request(
        "https://usage-ingress.internal/internal/data-plane/usage",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-viran-signature": "ed25519=" + toBase64Url(signatureBytes)
          },
          body: asArrayBuffer(rawBody)
        }
      );
    }

    let existingReads = 0;
    let releaseInitialReads!: () => void;
    const initialReadGate = new Promise<void>(resolve => {
      releaseInitialReads = resolve;
    });
    let batchAttempts = 0;
    let committedBatches = 0;
    const database = {
      prepare(sql: string) {
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: baseReport.leaseId,
                    source_instance_id: baseReport.sourceInstanceId,
                    report_source_instance_id: baseReport.sourceInstanceId,
                    report_lease_id: baseReport.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "active",
                    subscription_id: baseReport.subscriptionId,
                    assignment_id: baseReport.assignmentId,
                    worker_id: baseReport.workerId,
                    source_instance_id: baseReport.sourceInstanceId,
                    measurement_epoch: baseReport.measurementEpoch,
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                return null;
              },
              async all() {
                existingReads += 1;
                if (existingReads === 2) releaseInitialReads();
                if (existingReads <= 2) {
                  await initialReadGate;
                  return { results: [] };
                }
                return {
                  results: [{
                    batch_id: baseReport.batchId,
                    idempotency_key: baseReport.idempotencyKey,
                    payload_hash: "f".repeat(64),
                    integrity_status: "validated"
                  }]
                };
              }
            };
          }
        };
      },
      async batch(_items: unknown[]) {
        batchAttempts += 1;
        if (batchAttempts === 1) {
          committedBatches += 1;
          return [
            { success: true, meta: { changes: 1 } },
            { success: true, meta: { changes: 1 } }
          ];
        }
        throw new Error("UNIQUE constraint failed: usage_batches.idempotency_key");
      }
    };

    const [firstRequest, secondRequest] = await Promise.all([
      signedRequest(baseReport),
      signedRequest(competingReport)
    ]);
    const [firstResponse, secondResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(firstRequest, {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(secondRequest, {
        DB: database as unknown as D1Database
      })
    ]);
    const responses = [
      { status: firstResponse.status, body: await firstResponse.json() as Record<string, string> },
      { status: secondResponse.status, body: await secondResponse.json() as Record<string, string> }
    ];

    expect(responses.filter(item => item.status === 202)).toHaveLength(1);
    expect(responses.filter(item => item.status === 409)).toHaveLength(1);
    expect(responses.filter(item => item.body.status === "accepted")).toHaveLength(1);
    expect(responses.filter(item => item.body.error === "idempotency_conflict")).toHaveLength(1);
    expect(batchAttempts).toBe(2);
    expect(committedBatches).toBe(1);
    expect(existingReads).toBe(3);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent Lease sequence conflicts", () => {
  it("rejects concurrent reports with different idempotency keys for the same Lease sequence", async () => {
    const now = Date.now();
    const baseReport = {
      batchId: "batch-ingress-sequence-a",
      idempotencyKey: "usage:lease-ingress-sequence:sequence-0-a",
      sourceInstanceId: "source-ingress-sequence",
      measurementEpoch: "epoch-ingress-sequence",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-sequence",
      assignmentId: "assignment-ingress-sequence",
      workerId: "worker-ingress-sequence",
      leaseId: "lease-ingress-sequence",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const competingReport = {
      ...baseReport,
      batchId: "batch-ingress-sequence-b",
      idempotencyKey: "usage:lease-ingress-sequence:sequence-0-b",
      bytesUp: 101
    };
    const context = {
      sourceInstanceId: baseReport.sourceInstanceId,
      keyId: "key-ingress-sequence",
      keyVersion: 1,
      leaseId: baseReport.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);

    async function signedRequest(report: typeof baseReport): Promise<Request> {
      const rawBody = new TextEncoder().encode(JSON.stringify(report));
      const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
      ));
      return new Request(
        "https://usage-ingress.internal/internal/data-plane/usage",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-viran-signature": "ed25519=" + toBase64Url(signatureBytes)
          },
          body: asArrayBuffer(rawBody)
        }
      );
    }

    let existingReads = 0;
    let releaseInitialReads!: () => void;
    const initialReadGate = new Promise<void>(resolve => {
      releaseInitialReads = resolve;
    });
    let batchAttempts = 0;
    let committedBatches = 0;
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: baseReport.leaseId,
                    source_instance_id: baseReport.sourceInstanceId,
                    report_source_instance_id: baseReport.sourceInstanceId,
                    report_lease_id: baseReport.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "active",
                    subscription_id: baseReport.subscriptionId,
                    assignment_id: baseReport.assignmentId,
                    worker_id: baseReport.workerId,
                    source_instance_id: baseReport.sourceInstanceId,
                    measurement_epoch: baseReport.measurementEpoch,
                    issued_at: now - 1_000,
                    expires_at: now + 1_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 2_000
                  };
                }
                return null;
              },
              async all() {
                existingReads += 1;
                if (existingReads === 2) releaseInitialReads();
                if (existingReads <= 2) {
                  await initialReadGate;
                  return { results: [] };
                }
                return {
                  results: [{
                    batch_id: baseReport.batchId,
                    idempotency_key: baseReport.idempotencyKey,
                    payload_hash: "a".repeat(64),
                    integrity_status: "validated"
                  }]
                };
              }
            };
          }
        };
      },
      async batch(_items: unknown[]) {
        batchAttempts += 1;
        if (batchAttempts === 1) {
          committedBatches += 1;
          return [
            { success: true, meta: { changes: 1 } },
            { success: true, meta: { changes: 1 } }
          ];
        }
        throw new Error(
          "UNIQUE constraint failed: usage_batches.lease_id, usage_batches.sequence_number"
        );
      }
    };

    const [firstRequest, secondRequest] = await Promise.all([
      signedRequest(baseReport),
      signedRequest(competingReport)
    ]);
    const [firstResponse, secondResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(firstRequest, {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(secondRequest, {
        DB: database as unknown as D1Database
      })
    ]);
    const responses = [
      { status: firstResponse.status, body: await firstResponse.json() as Record<string, string> },
      { status: secondResponse.status, body: await secondResponse.json() as Record<string, string> }
    ];

    expect(responses.filter(item => item.status === 202)).toHaveLength(1);
    expect(responses.filter(item => item.status === 409)).toHaveLength(1);
    expect(responses.filter(item => item.body.status === "accepted")).toHaveLength(1);
    expect(responses.filter(item => item.body.error === "idempotency_conflict")).toHaveLength(1);
    expect(batchAttempts).toBe(2);
    expect(committedBatches).toBe(1);
    expect(existingReads).toBe(3);
    expect(statements.filter(sql => sql.includes("INSERT INTO usage_batches"))).toHaveLength(2);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent idempotency-key reuse", () => {
  it("rejects concurrent reports reusing an idempotency key for a different Lease sequence", async () => {
    const now = Date.now();
    const baseReport = {
      batchId: "batch-ingress-key-reuse-a",
      idempotencyKey: "usage:lease-ingress-key-reuse:shared-key",
      sourceInstanceId: "source-ingress-key-reuse",
      measurementEpoch: "epoch-ingress-key-reuse",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-key-reuse",
      assignmentId: "assignment-ingress-key-reuse",
      workerId: "worker-ingress-key-reuse",
      leaseId: "lease-ingress-key-reuse",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const competingReport = {
      ...baseReport,
      batchId: "batch-ingress-key-reuse-b",
      sequenceNumber: 1,
      bytesUp: 101
    };
    const context = {
      sourceInstanceId: baseReport.sourceInstanceId,
      keyId: "key-ingress-key-reuse",
      keyVersion: 1,
      leaseId: baseReport.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);

    async function signedRequest(report: typeof baseReport): Promise<Request> {
      const rawBody = new TextEncoder().encode(JSON.stringify(report));
      const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
      ));
      return new Request(
        "https://usage-ingress.internal/internal/data-plane/usage",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-viran-signature": "ed25519=" + toBase64Url(signatureBytes)
          },
          body: asArrayBuffer(rawBody)
        }
      );
    }

    let existingReads = 0;
    let releaseInitialReads!: () => void;
    const initialReadGate = new Promise<void>(resolve => {
      releaseInitialReads = resolve;
    });
    let batchAttempts = 0;
    let committedBatches = 0;
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: baseReport.leaseId,
                    source_instance_id: baseReport.sourceInstanceId,
                    report_source_instance_id: baseReport.sourceInstanceId,
                    report_lease_id: baseReport.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "active",
                    subscription_id: baseReport.subscriptionId,
                    assignment_id: baseReport.assignmentId,
                    worker_id: baseReport.workerId,
                    source_instance_id: baseReport.sourceInstanceId,
                    measurement_epoch: baseReport.measurementEpoch,
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                return null;
              },
              async all() {
                existingReads += 1;
                if (existingReads === 2) releaseInitialReads();
                if (existingReads <= 2) {
                  await initialReadGate;
                  return { results: [] };
                }
                return {
                  results: [{
                    batch_id: baseReport.batchId,
                    idempotency_key: baseReport.idempotencyKey,
                    payload_hash: "b".repeat(64),
                    integrity_status: "validated"
                  }]
                };
              }
            };
          }
        };
      },
      async batch(_items: unknown[]) {
        batchAttempts += 1;
        if (batchAttempts === 1) {
          committedBatches += 1;
          return [
            { success: true, meta: { changes: 1 } },
            { success: true, meta: { changes: 1 } }
          ];
        }
        throw new Error("UNIQUE constraint failed: usage_batches.idempotency_key");
      }
    };

    const [firstRequest, secondRequest] = await Promise.all([
      signedRequest(baseReport),
      signedRequest(competingReport)
    ]);
    const [firstResponse, secondResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(firstRequest, {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(secondRequest, {
        DB: database as unknown as D1Database
      })
    ]);
    const responses = [
      { status: firstResponse.status, body: await firstResponse.json() as Record<string, string> },
      { status: secondResponse.status, body: await secondResponse.json() as Record<string, string> }
    ];

    expect(responses.filter(item => item.status === 202)).toHaveLength(1);
    expect(responses.filter(item => item.status === 409)).toHaveLength(1);
    expect(responses.filter(item => item.body.status === "accepted")).toHaveLength(1);
    expect(responses.filter(item => item.body.error === "idempotency_conflict")).toHaveLength(1);
    expect(batchAttempts).toBe(2);
    expect(committedBatches).toBe(1);
    expect(existingReads).toBe(3);
    expect(statements.filter(sql => sql.includes("INSERT INTO usage_batches"))).toHaveLength(2);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent batch-id reuse", () => {
  it("rejects concurrent reports reusing a batch ID with a different idempotency key", async () => {
    const now = Date.now();
    const baseReport = {
      batchId: "batch-ingress-key-reuse-a",
      idempotencyKey: "usage:lease-ingress-key-reuse:key-a",
      sourceInstanceId: "source-ingress-key-reuse",
      measurementEpoch: "epoch-ingress-key-reuse",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-key-reuse",
      assignmentId: "assignment-ingress-key-reuse",
      workerId: "worker-ingress-key-reuse",
      leaseId: "lease-ingress-key-reuse",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const competingReport = {
      ...baseReport,
      batchId: "batch-ingress-key-reuse-a",
      idempotencyKey: "usage:lease-ingress-key-reuse:key-b",
      sequenceNumber: 1,
      bytesUp: 101
    };
    const context = {
      sourceInstanceId: baseReport.sourceInstanceId,
      keyId: "key-ingress-key-reuse",
      keyVersion: 1,
      leaseId: baseReport.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);

    async function signedRequest(report: typeof baseReport): Promise<Request> {
      const rawBody = new TextEncoder().encode(JSON.stringify(report));
      const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
      ));
      return new Request(
        "https://usage-ingress.internal/internal/data-plane/usage",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-viran-signature": "ed25519=" + toBase64Url(signatureBytes)
          },
          body: asArrayBuffer(rawBody)
        }
      );
    }

    let existingReads = 0;
    let releaseInitialReads!: () => void;
    const initialReadGate = new Promise<void>(resolve => {
      releaseInitialReads = resolve;
    });
    let batchAttempts = 0;
    let committedBatches = 0;
    const statements: string[] = [];
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: baseReport.leaseId,
                    source_instance_id: baseReport.sourceInstanceId,
                    report_source_instance_id: baseReport.sourceInstanceId,
                    report_lease_id: baseReport.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "active",
                    subscription_id: baseReport.subscriptionId,
                    assignment_id: baseReport.assignmentId,
                    worker_id: baseReport.workerId,
                    source_instance_id: baseReport.sourceInstanceId,
                    measurement_epoch: baseReport.measurementEpoch,
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                return null;
              },
              async all() {
                existingReads += 1;
                if (existingReads === 2) releaseInitialReads();
                if (existingReads <= 2) {
                  await initialReadGate;
                  return { results: [] };
                }
                return {
                  results: [{
                    batch_id: baseReport.batchId,
                    idempotency_key: baseReport.idempotencyKey,
                    payload_hash: "b".repeat(64),
                    integrity_status: "validated"
                  }]
                };
              }
            };
          }
        };
      },
      async batch(_items: unknown[]) {
        batchAttempts += 1;
        if (batchAttempts === 1) {
          committedBatches += 1;
          return [
            { success: true, meta: { changes: 1 } },
            { success: true, meta: { changes: 1 } }
          ];
        }
        throw new Error("UNIQUE constraint failed: usage_batches.batch_id");
      }
    };

    const [firstRequest, secondRequest] = await Promise.all([
      signedRequest(baseReport),
      signedRequest(competingReport)
    ]);
    const [firstResponse, secondResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(firstRequest, {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(secondRequest, {
        DB: database as unknown as D1Database
      })
    ]);
    const responses = [
      { status: firstResponse.status, body: await firstResponse.json() as Record<string, string> },
      { status: secondResponse.status, body: await secondResponse.json() as Record<string, string> }
    ];

    expect(responses.filter(item => item.status === 202)).toHaveLength(1);
    expect(responses.filter(item => item.status === 409)).toHaveLength(1);
    expect(responses.filter(item => item.body.status === "accepted")).toHaveLength(1);
    expect(responses.filter(item => item.body.error === "idempotency_conflict")).toHaveLength(1);
    expect(batchAttempts).toBe(2);
    expect(committedBatches).toBe(1);
    expect(existingReads).toBe(3);
    expect(statements.filter(sql => sql.includes("INSERT INTO usage_batches"))).toHaveLength(2);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent distinct Lease sequences", () => {
  it("accepts concurrent reports for different sequences of the same Lease", async () => {
    const now = Date.now();
    const baseReport = {
      batchId: "batch-ingress-distinct-sequence-a",
      idempotencyKey: "usage:lease-ingress-distinct-sequence:sequence-0",
      sourceInstanceId: "source-ingress-distinct-sequence",
      measurementEpoch: "epoch-ingress-distinct-sequence",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-distinct-sequence",
      assignmentId: "assignment-ingress-distinct-sequence",
      workerId: "worker-ingress-distinct-sequence",
      leaseId: "lease-ingress-distinct-sequence",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const competingReport = {
      ...baseReport,
      batchId: "batch-ingress-distinct-sequence-b",
      idempotencyKey: "usage:lease-ingress-distinct-sequence:sequence-1",
      sequenceNumber: 1,
      bytesUp: 101
    };
    const context = {
      sourceInstanceId: baseReport.sourceInstanceId,
      keyId: "key-ingress-distinct-sequence",
      keyVersion: 1,
      leaseId: baseReport.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);

    async function signedRequest(report: typeof baseReport): Promise<Request> {
      const rawBody = new TextEncoder().encode(JSON.stringify(report));
      const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
      ));
      return new Request(
        "https://usage-ingress.internal/internal/data-plane/usage",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-viran-signature": "ed25519=" + toBase64Url(signatureBytes)
          },
          body: asArrayBuffer(rawBody)
        }
      );
    }

    const statements: string[] = [];
    let existingReads = 0;
    let batchCalls = 0;
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: baseReport.leaseId,
                    source_instance_id: baseReport.sourceInstanceId,
                    report_source_instance_id: baseReport.sourceInstanceId,
                    report_lease_id: baseReport.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "active",
                    subscription_id: baseReport.subscriptionId,
                    assignment_id: baseReport.assignmentId,
                    worker_id: baseReport.workerId,
                    source_instance_id: baseReport.sourceInstanceId,
                    measurement_epoch: baseReport.measurementEpoch,
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                return null;
              },
              async all() {
                existingReads += 1;
                return { results: [] };
              }
            };
          }
        };
      },
      async batch(items: unknown[]) {
        batchCalls += 1;
        return items.map(() => ({ success: true, meta: { changes: 1 } }));
      }
    };

    const [firstRequest, secondRequest] = await Promise.all([
      signedRequest(baseReport),
      signedRequest(competingReport)
    ]);
    const [firstResponse, secondResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(firstRequest, {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(secondRequest, {
        DB: database as unknown as D1Database
      })
    ]);
    const responses = [
      { status: firstResponse.status, body: await firstResponse.json() as Record<string, string> },
      { status: secondResponse.status, body: await secondResponse.json() as Record<string, string> }
    ];

    expect(responses.map(item => item.status).sort()).toEqual([202, 202]);
    expect(responses.every(item => item.body.status === "accepted")).toBe(true);
    expect(responses.map(item => item.body.batch_id).sort()).toEqual([
      baseReport.batchId,
      competingReport.batchId
    ].sort());
    expect(existingReads).toBe(2);
    expect(batchCalls).toBe(2);
    expect(statements.filter(sql => sql.includes("INSERT INTO usage_batches"))).toHaveLength(2);
  });
});


describe("dedicated Data Plane Usage ingress Worker concurrent out-of-order sequences", () => {
  it("accepts sequence 1 arriving before sequence 0 for the same Lease", async () => {
    const now = Date.now();
    const firstSequence = {
      batchId: "batch-ingress-out-of-order-0",
      idempotencyKey: "usage:lease-ingress-out-of-order:sequence-0",
      sourceInstanceId: "source-ingress-out-of-order",
      measurementEpoch: "epoch-ingress-out-of-order",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-out-of-order",
      assignmentId: "assignment-ingress-out-of-order",
      workerId: "worker-ingress-out-of-order",
      leaseId: "lease-ingress-out-of-order",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now
    };
    const secondSequence = {
      ...firstSequence,
      batchId: "batch-ingress-out-of-order-1",
      idempotencyKey: "usage:lease-ingress-out-of-order:sequence-1",
      sequenceNumber: 1,
      bytesUp: 101
    };
    const context = {
      sourceInstanceId: firstSequence.sourceInstanceId,
      keyId: "key-ingress-out-of-order",
      keyVersion: 1,
      leaseId: firstSequence.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);

    async function signedRequest(report: typeof firstSequence): Promise<Request> {
      const rawBody = new TextEncoder().encode(JSON.stringify(report));
      const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
      const signatureBytes = new Uint8Array(await crypto.subtle.sign(
        { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
      ));
      return new Request(
        "https://usage-ingress.internal/internal/data-plane/usage",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-viran-signature": "ed25519=" + toBase64Url(signatureBytes)
          },
          body: asArrayBuffer(rawBody)
        }
      );
    }

    const statements: string[] = [];
    let batchCalls = 0;
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: firstSequence.leaseId,
                    source_instance_id: firstSequence.sourceInstanceId,
                    report_source_instance_id: firstSequence.sourceInstanceId,
                    report_lease_id: firstSequence.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "active",
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "active",
                    subscription_id: firstSequence.subscriptionId,
                    assignment_id: firstSequence.assignmentId,
                    worker_id: firstSequence.workerId,
                    source_instance_id: firstSequence.sourceInstanceId,
                    measurement_epoch: firstSequence.measurementEpoch,
                    issued_at: now - 1_000,
                    expires_at: now + 10_000,
                    closed_at: null,
                    reporting_cutoff_at: now + 20_000
                  };
                }
                return null;
              },
              async all() {
                return { results: [] };
              }
            };
          }
        };
      },
      async batch(items: unknown[]) {
        batchCalls += 1;
        return items.map(() => ({ success: true, meta: { changes: 1 } }));
      }
    };

    const [laterRequest, earlierRequest] = await Promise.all([
      signedRequest(secondSequence),
      signedRequest(firstSequence)
    ]);
    const [laterResponse, earlierResponse] = await Promise.all([
      dataPlaneUsageIngressWorker.fetch(laterRequest, {
        DB: database as unknown as D1Database
      }),
      dataPlaneUsageIngressWorker.fetch(earlierRequest, {
        DB: database as unknown as D1Database
      })
    ]);
    const responses = [
      { status: laterResponse.status, body: await laterResponse.json() as Record<string, string> },
      { status: earlierResponse.status, body: await earlierResponse.json() as Record<string, string> }
    ];

    expect(responses.map(item => item.status).sort()).toEqual([202, 202]);
    expect(responses.every(item => item.body.status === "accepted")).toBe(true);
    expect(responses.map(item => item.body.batch_id).sort()).toEqual([
      firstSequence.batchId,
      secondSequence.batchId
    ].sort());
    expect(batchCalls).toBe(2);
    expect(statements.filter(sql => sql.includes("INSERT INTO usage_batches"))).toHaveLength(2);
  });
});


describe("dedicated Data Plane Usage ingress Worker reporting grace", () => {
  it("accepts pre-expiry traffic reported after lease expiry but before reporting cutoff", async () => {
    const now = Date.now();
    const report = {
      batchId: "batch-ingress-reporting-grace",
      idempotencyKey: "usage:lease-ingress-reporting-grace:sequence-0",
      sourceInstanceId: "source-ingress-reporting-grace",
      measurementEpoch: "epoch-ingress-reporting-grace",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-reporting-grace",
      assignmentId: "assignment-ingress-reporting-grace",
      workerId: "worker-ingress-reporting-grace",
      leaseId: "lease-ingress-reporting-grace",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now - 2_000
    };
    const expiresAt = now - 1_000;
    const reportingCutoffAt = now + 600_000;
    const context = {
      sourceInstanceId: report.sourceInstanceId,
      keyId: "key-ingress-reporting-grace",
      keyVersion: 1,
      leaseId: report.leaseId
    };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
    const signatureBytes = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
    ));
    const signature = "ed25519=" + toBase64Url(signatureBytes);

    const statements: string[] = [];
    let batchCalls = 0;
    const database = {
      prepare(sql: string) {
        statements.push(sql);
        return {
          bind(..._values: unknown[]) {
            return {
              async first() {
                if (sql.includes("data_plane_lease_signing_key_pins")) {
                  return {
                    lease_id: report.leaseId,
                    source_instance_id: report.sourceInstanceId,
                    report_source_instance_id: report.sourceInstanceId,
                    report_lease_id: report.leaseId,
                    key_id: context.keyId,
                    key_version: context.keyVersion,
                    public_key_raw: publicKeyRaw,
                    algorithm: "Ed25519",
                    source_status: "active",
                    key_status: "active",
                    verify_until: null,
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    lease_status: "expired",
                    issued_at: now - 10_000,
                    expires_at: expiresAt,
                    closed_at: null,
                    reporting_cutoff_at: reportingCutoffAt
                  };
                }
                if (sql.includes("SELECT reporting_mode")) {
                  return {
                    reporting_mode: "data_plane_stream",
                    reporting_state: "pending",
                    reservation_state: "held",
                    reservation_held_bytes: 10_000,
                    status: "expired",
                    subscription_id: report.subscriptionId,
                    assignment_id: report.assignmentId,
                    worker_id: report.workerId,
                    source_instance_id: report.sourceInstanceId,
                    measurement_epoch: report.measurementEpoch,
                    issued_at: now - 10_000,
                    expires_at: expiresAt,
                    closed_at: null,
                    reporting_cutoff_at: reportingCutoffAt
                  };
                }
                return null;
              },
              async all() {
                return { results: [] };
              }
            };
          }
        };
      },
      async batch(items: unknown[]) {
        batchCalls += 1;
        return items.map(() => ({ success: true, meta: { changes: 1 } }));
      }
    };

    const response = await dataPlaneUsageIngressWorker.fetch(
      new Request("https://usage-ingress.internal/internal/data-plane/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-signature": signature
        },
        body: asArrayBuffer(rawBody)
      }),
      { DB: database as unknown as D1Database }
    );

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      status: "accepted",
      batch_id: report.batchId
    });
    expect(statements.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
    expect(statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(true);
    expect(batchCalls).toBe(1);
  });
});
