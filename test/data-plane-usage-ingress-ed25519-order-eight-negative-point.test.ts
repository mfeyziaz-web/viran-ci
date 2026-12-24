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

describe("Data Plane Usage ingress Ed25519 order-eight negative-point pinned key", () => {
  it("rejects the opposite-x canonical order-eight point before Usage ingestion", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const report = {
      batchId: "batch-ingress-ed25519-order-eight-negative-point",
      idempotencyKey: "usage:lease-ingress-ed25519-order-eight-negative-point",
      sourceInstanceId: "source-ingress-ed25519-order-eight-negative-point",
      measurementEpoch: "epoch-ingress-ed25519-order-eight-negative-point",
      sequenceNumber: 0,
      subscriptionId: "subscription-ingress-ed25519-order-eight-negative-point",
      assignmentId: "assignment-ingress-ed25519-order-eight-negative-point",
      workerId: "worker-ingress-ed25519-order-eight-negative-point",
      leaseId: "lease-ingress-ed25519-order-eight-negative-point",
      bytesUp: 100,
      bytesDown: 200,
      observedAt: now - 1_000
    };
    const context = {
      sourceInstanceId: report.sourceInstanceId,
      keyId: "key-ingress-ed25519-order-eight-negative-point",
      keyVersion: 1,
      leaseId: report.leaseId
    };
    const signingPair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, signingPair.privateKey, asArrayBuffer(message)
    ));

    // Negating the x-coordinate changes only the compressed sign bit.
    // This is the canonical opposite-x point and remains in the order-eight torsion subgroup.
    const negativeOrderEightPublicKeyRaw = Uint8Array.from([
      0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f,
      0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10, 0x67, 0x0f,
      0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6,
      0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0xfa
    ]);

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
                    public_key_raw: negativeOrderEightPublicKeyRaw,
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

    const pinnedPublicKey = await crypto.subtle.importKey(
      "raw", negativeOrderEightPublicKeyRaw, { name: "Ed25519" }, false, ["verify"]
    );
    expect(await crypto.subtle.verify(
      { name: "Ed25519" }, pinnedPublicKey,
      asArrayBuffer(signature), asArrayBuffer(message)
    )).toBe(false);

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("data_plane_lease_signing_key_pins");
    expect(statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(false);
    expect(statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
    expect(batchCalls).toBe(0);
  });
});
