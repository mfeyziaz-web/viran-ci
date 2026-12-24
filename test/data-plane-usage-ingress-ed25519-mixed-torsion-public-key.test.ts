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
    batchId: "batch-ingress-ed25519-public-key-mixed-torsion",
    idempotencyKey: "usage:lease-ingress-ed25519-public-key-mixed-torsion",
    sourceInstanceId: "source-ingress-ed25519-public-key-mixed-torsion",
    measurementEpoch: "epoch-ingress-ed25519-public-key-mixed-torsion",
    sequenceNumber: 0,
    subscriptionId: "subscription-ingress-ed25519-public-key-mixed-torsion",
    assignmentId: "assignment-ingress-ed25519-public-key-mixed-torsion",
    workerId: "worker-ingress-ed25519-public-key-mixed-torsion",
    leaseId: "lease-ingress-ed25519-public-key-mixed-torsion",
    bytesUp: 100,
    bytesDown: 200,
    observedAt: now - 1_000
  };
  const context = {
    sourceInstanceId: report.sourceInstanceId,
    keyId: "key-ingress-ed25519-public-key-mixed-torsion",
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

  // This is the Edwards25519 point B + T, where B is the prime-order base
  // point and T is the canonical order-eight point used in the adjacent tests.
  // Therefore [L](B + T) = [L]T != identity: it is on-curve, canonical,
  // non-identity, but contains a non-zero torsion component.
  const mixedTorsionPublicKeyRaw = Uint8Array.from([
    0x98, 0x51, 0x9e, 0xad, 0xf3, 0x5b, 0x99, 0x52,
    0x33, 0xb5, 0x1b, 0x5c, 0xd2, 0x3e, 0x9c, 0xc5,
    0xa2, 0x8b, 0x63, 0x9b, 0x5a, 0x4a, 0xf0, 0xec,
    0x90, 0x3c, 0xb9, 0x60, 0xd8, 0x1b, 0x78, 0x19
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
                  public_key_raw: mixedTorsionPublicKeyRaw,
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

  return { response, statements, batchCalls };
}

describe("dedicated Data Plane Usage ingress Ed25519 mixed-torsion pinned public key", () => {
  it("rejects a canonical on-curve key with a non-zero torsion component before Usage ingestion", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const result = await makeRequest(now);

    expect(result.response.status).toBe(401);
    await expect(result.response.json()).resolves.toEqual({ error: "unauthorized" });
    expect(result.statements).toHaveLength(1);
    expect(result.statements[0]).toContain("data_plane_lease_signing_key_pins");
    expect(result.statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(false);
    expect(result.statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
    expect(result.batchCalls).toBe(0);
  });
});
