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

function makeNonCanonicalScalarSignature(signature: Uint8Array): Uint8Array {
  // Ed25519 subgroup order L, encoded as a 32-byte little-endian integer.
  const order = Uint8Array.from(
    "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010"
      .match(/../g)!
      .map(byte => Number.parseInt(byte, 16))
  );
  const result = signature.slice();
  let carry = 0;
  for (let index = 0; index < 32; index += 1) {
    const sum = result[32 + index] + order[index] + carry;
    result[32 + index] = sum & 0xff;
    carry = sum >>> 8;
  }
  if (carry !== 0) throw new Error("unexpected_ed25519_scalar_overflow");
  return result;
}

async function makeRequest(now: number) {
  const report = {
    batchId: "batch-ingress-noncanonical-ed25519-scalar",
    idempotencyKey: "usage:lease-ingress-noncanonical-ed25519-scalar",
    sourceInstanceId: "source-ingress-noncanonical-ed25519-scalar",
    measurementEpoch: "epoch-ingress-noncanonical-ed25519-scalar",
    sequenceNumber: 0,
    subscriptionId: "subscription-ingress-noncanonical-ed25519-scalar",
    assignmentId: "assignment-ingress-noncanonical-ed25519-scalar",
    workerId: "worker-ingress-noncanonical-ed25519-scalar",
    leaseId: "lease-ingress-noncanonical-ed25519-scalar",
    bytesUp: 100,
    bytesDown: 200,
    observedAt: now - 1_000
  };
  const context = {
    sourceInstanceId: report.sourceInstanceId,
    keyId: "key-ingress-noncanonical-ed25519-scalar",
    keyVersion: 1,
    leaseId: report.leaseId
  };
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
  const rawBody = new TextEncoder().encode(JSON.stringify(report));
  const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
  const validSignature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
  ));
  const nonCanonicalSignature = makeNonCanonicalScalarSignature(validSignature);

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
        "x-viran-signature": "ed25519=" + toBase64Url(nonCanonicalSignature)
      },
      body: asArrayBuffer(rawBody)
    }),
    { DB: database as unknown as D1Database }
  );

  return { response, statements, batchCalls, validSignature, nonCanonicalSignature, publicKeyRaw, message };
}

describe("dedicated Data Plane Usage ingress non-canonical Ed25519 scalar", () => {
  it("rejects an otherwise valid signature with S increased by the subgroup order", async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);

    const result = await makeRequest(now);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      result.publicKeyRaw,
      { name: "Ed25519" },
      false,
      ["verify"]
    );

    expect(await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, asArrayBuffer(result.validSignature), asArrayBuffer(result.message)
    )).toBe(true);
    expect(await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, asArrayBuffer(result.nonCanonicalSignature), asArrayBuffer(result.message)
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
