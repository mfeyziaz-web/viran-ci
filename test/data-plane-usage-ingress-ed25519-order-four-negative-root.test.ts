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

async function makeRequest(now: number) {
  const report = {
    batchId: "batch-ingress-ed25519-public-key-order-four-negative-root",
    idempotencyKey: "usage:lease-ingress-ed25519-public-key-order-four-negative-root",
    sourceInstanceId: "source-ingress-ed25519-public-key-order-four-negative-root",
    measurementEpoch: "epoch-ingress-ed25519-public-key-order-four-negative-root",
    sequenceNumber: 0,
    subscriptionId: "subscription-ingress-ed25519-public-key-order-four-negative-root",
    assignmentId: "assignment-ingress-ed25519-public-key-order-four-negative-root",
    workerId: "worker-ingress-ed25519-public-key-order-four-negative-root",
    leaseId: "lease-ingress-ed25519-public-key-order-four-negative-root",
    bytesUp: 100,
    bytesDown: 200,
    observedAt: now - 1_000
  };
  const context = {
    sourceInstanceId: report.sourceInstanceId,
    keyId: "key-ingress-ed25519-public-key-order-four-negative-root",
    keyVersion: 1,
    leaseId: report.leaseId
  };
  const signingPair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const rawBody = new TextEncoder().encode(JSON.stringify(report));
  const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    signingPair.privateKey,
    asArrayBuffer(message)
  ));

  // Canonical compressed Edwards25519 point with y = 0 and x-sign bit set.
  // This selects x = -sqrt(-1), a non-identity point of order four.
  const orderFourPublicKeyRaw = new Uint8Array(32);
  orderFourPublicKeyRaw[31] = 0x80;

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
                  public_key_raw: orderFourPublicKeyRaw,
                  algorithm: "Ed25519",
                  source_status: "active",
                  key_status: "active",
                  verify_until: null,
                  reporting_mode: "data_plane_stream",
                  reporting_state: "pending",
                  reservation_state: "held",
                  lease_status: "active",
                  issued_at: now - 5_000,
                  expires_at: now + 60_000,
                  closed_at: null,
                  reporting_cutoff_at: now + 660_000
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
        "x-viran-signature": "ed25519=" + toBase64Url(signature)
      },
      body: asArrayBuffer(rawBody)
    }),
    { DB: database as unknown as D1Database }
  );

  return { response, statements, batchCalls, orderFourPublicKeyRaw, signature, message };
}

describe("dedicated Data Plane Usage ingress Ed25519 pinned public key with an order-four point", () => {
  it("rejects the non-identity order-four point used as a pinned signing key before Usage ingestion", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const result = await makeRequest(now);
    const pinnedPublicKey = await crypto.subtle.importKey(
      "raw", result.orderFourPublicKeyRaw, { name: "Ed25519" }, false, ["verify"]
    );
    expect(await crypto.subtle.verify(
      { name: "Ed25519" }, pinnedPublicKey,
      asArrayBuffer(result.signature), asArrayBuffer(result.message)
    )).toBe(false);

    expect(result.response.status).toBe(401);
    await expect(result.response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(result.statements).toHaveLength(1);
    expect(result.statements[0]).toContain("data_plane_lease_signing_key_pins");
    expect(result.statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(false);
    expect(result.statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
    expect(result.batchCalls).toBe(0);
  });
});
