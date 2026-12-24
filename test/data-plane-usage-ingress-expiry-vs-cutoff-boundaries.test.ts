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

describe("dedicated Data Plane Usage ingress combined Lease and reporting-cutoff boundaries", () => {
  it("rejects an observation one millisecond after expiry even when received exactly at the inclusive reporting cutoff", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const expiresAt = now - 600_000;
    const reportingCutoffAt = now;
    const report = {
      batchId: "batch-ingress-expiry-vs-cutoff",
      idempotencyKey: "usage:lease-ingress-expiry-vs-cutoff:sequence-0",
      sourceInstanceId: "source-ingress-expiry-vs-cutoff",
      measurementEpoch: "epoch-ingress-expiry-vs-cutoff",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-expiry-vs-cutoff",
      assignmentId: "assignment-ingress-expiry-vs-cutoff",
      workerId: "worker-ingress-expiry-vs-cutoff",
      leaseId: "lease-ingress-expiry-vs-cutoff",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: expiresAt + 1
    };
    const context = {
      sourceInstanceId: report.sourceInstanceId,
      keyId: "key-ingress-expiry-vs-cutoff",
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
                    issued_at: expiresAt - 10_000,
                    expires_at: expiresAt,
                    closed_at: null,
                    reporting_cutoff_at: reportingCutoffAt
                  };
                }
                if (sql.includes("SELECT reporting_mode")) return {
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
                  issued_at: expiresAt - 10_000,
                  expires_at: expiresAt,
                  closed_at: null,
                  reporting_cutoff_at: reportingCutoffAt
                };
                throw new Error("Usage ingestion must not be reached for a post-expiry observation");
              },
              async all() {
                return { results: [] };
              }
            };
          }
        };
      },
      async batch(_items: unknown[]) {
        batchCalls += 1;
        return [];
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

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: "observed_outside_lease_window" });
    expect(statements.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
    expect(statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(true);
    expect(statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
    expect(batchCalls).toBe(0);
  });
});
