import { describe, expect, it } from "vitest";
import dataPlaneUsageIngressWorker from "../src/internal/data-plane-usage-ingress-worker";
import { buildDataPlaneUsageSignatureMessage } from "../src/services/data-plane-usage-ed25519-signature";

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer as ArrayBuffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

describe("dedicated Data Plane Usage ingress post-expiry observation", () => {
  it("rejects traffic observed after Lease expiry even when received before reporting cutoff", async () => {
    const now = Date.now();
    const report = {
      batchId: "batch-ingress-post-expiry-observation",
      idempotencyKey: "usage:lease-ingress-post-expiry-observation:sequence-0",
      sourceInstanceId: "source-ingress-post-expiry-observation",
      measurementEpoch: "epoch-ingress-post-expiry-observation",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-post-expiry-observation",
      assignmentId: "assignment-ingress-post-expiry-observation",
      workerId: "worker-ingress-post-expiry-observation",
      leaseId: "lease-ingress-post-expiry-observation",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now - 4_000
    };
    const expiresAt = now - 5_000;
    const reportingCutoffAt = now + 600_000;
    const context = {
      sourceInstanceId: report.sourceInstanceId,
      keyId: "key-ingress-post-expiry-observation",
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
                  issued_at: now - 10_000,
                  expires_at: expiresAt,
                  closed_at: null,
                  reporting_cutoff_at: reportingCutoffAt
                };
                throw new Error("Usage ingestion must not be reached for post-expiry traffic");
              },
              async all() { return { results: [] }; }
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
    expect(statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(true);
    expect(statements.some(sql => sql.includes("data_plane_lease_signing_key_pins"))).toBe(true);
    expect(statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(true);
    expect(statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
    expect(batchCalls).toBe(0);
  });
});
