import { afterEach, describe, expect, it, vi } from "vitest";
import dataPlaneUsageIngressWorker from "../src/internal/data-plane-usage-ingress-worker";
import { buildDataPlaneUsageSignatureMessage } from "../src/services/data-plane-usage-ed25519-signature";

afterEach(() => {
  vi.restoreAllMocks();
});

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer as ArrayBuffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

async function makeSignedRequest(now: number, verifyUntil: number) {
  const issuedAt = now - 5_000;
  const expiresAt = now + 60_000;
  const report = {
    batchId: "batch-ingress-verify-only-boundary",
    idempotencyKey: "usage:lease-ingress-verify-only-boundary:sequence-0",
    sourceInstanceId: "source-ingress-verify-only-boundary",
    measurementEpoch: "epoch-ingress-verify-only-boundary",
    sequenceNumber: 0,
    subscriptionId: "subscription-ingress-verify-only-boundary",
    assignmentId: "assignment-ingress-verify-only-boundary",
    workerId: "worker-ingress-verify-only-boundary",
    leaseId: "lease-ingress-verify-only-boundary",
    bytesUp: 100,
    bytesDown: 200,
    observedAt: now - 1_000
  };
  const context = {
    sourceInstanceId: report.sourceInstanceId,
    keyId: "key-ingress-verify-only-boundary",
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
                  key_status: "verify_only",
                  verify_until: verifyUntil,
                  reporting_mode: "data_plane_stream",
                  reporting_state: "pending",
                  reservation_state: "held",
                  lease_status: "active",
                  issued_at: issuedAt,
                  expires_at: expiresAt,
                  closed_at: null,
                  reporting_cutoff_at: expiresAt + 600_000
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
                  issued_at: issuedAt,
                  expires_at: expiresAt,
                  closed_at: null,
                  reporting_cutoff_at: expiresAt + 600_000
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

  return { response, statements, batchCalls };
}

describe("dedicated Data Plane Usage ingress verify-only key deadline", () => {
  it("accepts a signed report received exactly at verify_until", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const result = await makeSignedRequest(now, now);

    expect(result.response.status).toBe(202);
    await expect(result.response.json()).resolves.toEqual({
      status: "accepted",
      batch_id: "batch-ingress-verify-only-boundary"
    });
    expect(result.statements.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
    expect(result.statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(true);
    expect(result.statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(true);
    expect(result.batchCalls).toBe(1);
  });

  it("rejects a signed report received one millisecond after verify_until before Usage ingestion", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const result = await makeSignedRequest(now, now - 1);

    expect(result.response.status).toBe(401);
    await expect(result.response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(result.statements).toHaveLength(1);
    expect(result.statements[0]).toContain("data_plane_lease_signing_key_pins");
    expect(result.statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(false);
    expect(result.statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
    expect(result.batchCalls).toBe(0);
  });
});
