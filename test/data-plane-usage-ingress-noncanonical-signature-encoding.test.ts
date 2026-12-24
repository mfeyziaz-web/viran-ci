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

async function makeRequest(now: number, encoding: "padded" | "invalid-character") {
  const report = {
    batchId: `batch-ingress-noncanonical-signature-${encoding}`,
    idempotencyKey: `usage:lease-ingress-noncanonical-signature:${encoding}`,
    sourceInstanceId: "source-ingress-noncanonical-signature",
    measurementEpoch: "epoch-ingress-noncanonical-signature",
    sequenceNumber: encoding === "padded" ? 0 : 1,
    subscriptionId: "subscription-ingress-noncanonical-signature",
    assignmentId: "assignment-ingress-noncanonical-signature",
    workerId: "worker-ingress-noncanonical-signature",
    leaseId: "lease-ingress-noncanonical-signature",
    bytesUp: 100,
    bytesDown: 200,
    observedAt: now - 1_000
  };
  const context = {
    sourceInstanceId: report.sourceInstanceId,
    keyId: "key-ingress-noncanonical-signature",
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
  const canonicalSignature = toBase64Url(signatureBytes);
  const malformedSignature = encoding === "padded"
    ? canonicalSignature + "="
    : canonicalSignature + "!";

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
        "x-viran-signature": "ed25519=" + malformedSignature
      },
      body: asArrayBuffer(rawBody)
    }),
    { DB: database as unknown as D1Database }
  );

  return { response, statements, batchCalls };
}

describe("dedicated Data Plane Usage ingress non-canonical Ed25519 signature encoding", () => {
  it.each(["padded", "invalid-character"] as const)(
    "rejects a valid signature altered with %s encoding before Usage ingestion",
    async encoding => {
      const now = 1_800_000_000_000;
      vi.spyOn(Date, "now").mockReturnValue(now);

      const result = await makeRequest(now, encoding);

      expect(result.response.status).toBe(401);
      await expect(result.response.json()).resolves.toEqual({ error: "unauthorized" });
      expect(result.statements).toHaveLength(0);
      expect(result.statements.some(sql => sql.includes("SELECT reporting_mode"))).toBe(false);
      expect(result.statements.some(sql => sql.includes("INSERT INTO usage_batches"))).toBe(false);
      expect(result.batchCalls).toBe(0);
    }
  );
});
