import { describe, expect, it, vi } from "vitest";
import type { DataPlaneUsageReport } from "../src/providers/data-plane";
import { buildDataPlaneUsageSignatureMessage } from "../src/services/data-plane-usage-ed25519-signature";
import { verifyDataPlaneUsageReportWithPinnedKey } from "../src/services/data-plane-usage-pinned-verification";

const report: DataPlaneUsageReport = {
  batchId: "batch-0001",
  idempotencyKey: "usage:lease-0001:sequence-0",
  sourceInstanceId: "source-0001",
  measurementEpoch: "epoch-0001",
  sequenceNumber: 0,
  subscriptionId: "subscription-0001",
  assignmentId: "assignment-0001",
  workerId: "worker-0001",
  leaseId: "lease-0001",
  bytesUp: 100,
  bytesDown: 200,
  observedAt: 2_000
};

const receivedAt = 2_100;
const context = {
  sourceInstanceId: "source-0001",
  keyId: "key-0001",
  keyVersion: 4,
  leaseId: "lease-0001"
};

function makeDatabase(publicKeyRaw: ArrayBuffer | null) {
  const first = vi.fn(async () => publicKeyRaw === null ? null : ({
    lease_id: "lease-0001",
    source_instance_id: "source-0001",
    report_source_instance_id: "source-0001",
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
    issued_at: 1_000,
    expires_at: 5_000,
    closed_at: null,
    reporting_cutoff_at: 6_000
  }));
  const bind = vi.fn(() => ({ first }));
  const prepare = vi.fn(() => ({ bind }));
  return {
    database: { prepare } as unknown as D1Database,
    prepare,
    bind
  };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer as ArrayBuffer;
}

async function signedRequest(rawBody: Uint8Array) {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"]
  ) as CryptoKeyPair;
  const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
  const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
  ));
  return {
    publicKeyRaw,
    signatureHeader: "ed25519=" + toBase64Url(signature)
  };
}

describe("Usage Ed25519 verification bound to immutable Lease pins", () => {
  it("verifies the exact raw body using the key resolved from the Lease pin", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(rawBody);
    const mock = makeDatabase(signed.publicKeyRaw);

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: mock.database,
      report,
      rawBody,
      signatureHeader: signed.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "authenticated" });

    expect(mock.prepare).toHaveBeenCalledOnce();
    expect(mock.bind).toHaveBeenCalledWith(report.leaseId, report.sourceInstanceId);
  });

  it("rejects a body changed after signing", async () => {
    const signedBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(signedBody);
    const changedBody = new TextEncoder().encode(JSON.stringify({
      ...report,
      bytesDown: report.bytesDown + 1
    }));
    const mock = makeDatabase(signed.publicKeyRaw);

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: mock.database,
      report,
      rawBody: changedBody,
      signatureHeader: signed.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "invalid_signature" });
  });

  it("fails closed when no usable immutable Lease pin resolves", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const signed = await signedRequest(rawBody);
    const mock = makeDatabase(null);

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: mock.database,
      report,
      rawBody,
      signatureHeader: signed.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "key_not_found" });
  });

  it("does not accept a signature made for another Lease context", async () => {
    const rawBody = new TextEncoder().encode(JSON.stringify(report));
    const otherContext = { ...context, leaseId: "other-lease" };
    const pair = await crypto.subtle.generateKey(
      { name: "Ed25519" }, true, ["sign", "verify"]
    ) as CryptoKeyPair;
    const publicKeyRaw = await crypto.subtle.exportKey("raw", pair.publicKey);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" },
      pair.privateKey,
      asArrayBuffer(buildDataPlaneUsageSignatureMessage(rawBody, otherContext))
    ));
    const mock = makeDatabase(publicKeyRaw);

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: mock.database,
      report,
      rawBody,
      signatureHeader: "ed25519=" + toBase64Url(signature),
      receivedAt
    })).resolves.toEqual({ status: "invalid_signature" });
  });
});


async function makeSignedPinnedKeyFixture(options: {
  keyStatus?: string;
  sourceStatus?: string;
  verifyUntil?: number | null;
} = {}) {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const rawBody = new TextEncoder().encode(JSON.stringify(report));
  const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
  ));

  // Reporting state, reservation state, lease status, and reporting-window
  // columns are intentionally absent: authentication must not depend on them.
  const row = {
    lease_id: report.leaseId,
    report_source_instance_id: report.sourceInstanceId,
    reporting_mode: "data_plane_stream",
    source_instance_id: report.sourceInstanceId,
    key_id: context.keyId,
    key_version: context.keyVersion,
    public_key_raw: asArrayBuffer(publicKeyRaw),
    algorithm: "Ed25519",
    source_status: options.sourceStatus ?? "active",
    key_status: options.keyStatus ?? "active",
    verify_until: options.verifyUntil ?? null
  };
  const database = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              return row;
            }
          };
        }
      };
    }
  } as unknown as D1Database;

  return {
    database,
    rawBody,
    signatureHeader: "ed25519=" + toBase64Url(signature)
  };
}

describe("pinned Usage authentication is independent of Lease eligibility", () => {
  it("authenticates a valid pinned signature without requiring an open reporting window", async () => {
    const fixture = await makeSignedPinnedKeyFixture();

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: fixture.database,
      report,
      rawBody: fixture.rawBody,
      signatureHeader: fixture.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "authenticated" });
  });

  it("continues to reject revoked signing keys", async () => {
    const fixture = await makeSignedPinnedKeyFixture({ keyStatus: "revoked" });

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: fixture.database,
      report,
      rawBody: fixture.rawBody,
      signatureHeader: fixture.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "key_untrusted" });
  });

  it("continues to reject revoked source instances", async () => {
    const fixture = await makeSignedPinnedKeyFixture({ sourceStatus: "revoked" });

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: fixture.database,
      report,
      rawBody: fixture.rawBody,
      signatureHeader: fixture.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "key_untrusted" });
  });

  it("honors the expiry of a verify-only signing key", async () => {
    const fixture = await makeSignedPinnedKeyFixture({
      keyStatus: "verify_only",
      verifyUntil: receivedAt - 1
    });

    await expect(verifyDataPlaneUsageReportWithPinnedKey({
      database: fixture.database,
      report,
      rawBody: fixture.rawBody,
      signatureHeader: fixture.signatureHeader,
      receivedAt
    })).resolves.toEqual({ status: "key_untrusted" });
  });
});
