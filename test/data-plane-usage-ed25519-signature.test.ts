import { describe, expect, it } from "vitest";
import {
  buildDataPlaneUsageSignatureMessage,
  isCanonicalDataPlaneUsageSignatureHeader,
  verifyDataPlaneUsageEd25519Signature
} from "../src/services/data-plane-usage-ed25519-signature";

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
}

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    publicKeyRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  };
}

const context = {
  sourceInstanceId: "source-instance-0001",
  keyId: "signing-key-0000001",
  keyVersion: 7,
  leaseId: "lease-000000001"
};

describe("Data Plane Ed25519 Usage signature primitive", () => {
  it("bounds signature-header decoding to the exact 64-byte Base64URL length", () => {
    expect(isCanonicalDataPlaneUsageSignatureHeader("ed25519=" + "A".repeat(86))).toBe(true);
    expect(isCanonicalDataPlaneUsageSignatureHeader("ed25519=" + "A".repeat(85))).toBe(false);
    expect(isCanonicalDataPlaneUsageSignatureHeader("ed25519=" + "A".repeat(87))).toBe(false);
    expect(isCanonicalDataPlaneUsageSignatureHeader("ed25519=" + "A".repeat(1_000_000))).toBe(false);
    expect(isCanonicalDataPlaneUsageSignatureHeader("sha256=" + "A".repeat(86))).toBe(false);
  });

  it("verifies the exact raw body bound to the immutable Lease and key context", async () => {
    const pair = await makeKeyPair();
    const rawBody = new TextEncoder().encode('{"batchId":"b1","bytesUp":10}');
    const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
    const signature = new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
    ));
    await expect(verifyDataPlaneUsageEd25519Signature({
      rawBody,
      signatureHeader: "ed25519=" + toBase64Url(signature),
      publicKeyRaw: pair.publicKeyRaw,
      context
    })).resolves.toBe(true);
  });

  it("rejects body changes, whitespace changes, and context substitution", async () => {
    const pair = await makeKeyPair();
    const rawBody = new TextEncoder().encode('{"batchId":"b1","bytesUp":10}');
    const message = buildDataPlaneUsageSignatureMessage(rawBody, context);
    const signature = toBase64Url(new Uint8Array(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, asArrayBuffer(message)
    )));
    const header = "ed25519=" + signature;
    const cases = [
      { rawBody: new TextEncoder().encode('{"batchId":"b1", "bytesUp":10}'), context },
      { rawBody, context: { ...context, leaseId: "other-lease-0001" } },
      { rawBody, context: { ...context, sourceInstanceId: "other-source-0001" } },
      { rawBody, context: { ...context, keyId: "other-signing-key" } },
      { rawBody, context: { ...context, keyVersion: 8 } }
    ];
    for (const candidate of cases) {
      await expect(verifyDataPlaneUsageEd25519Signature({
        ...candidate,
        signatureHeader: header,
        publicKeyRaw: pair.publicKeyRaw
      })).resolves.toBe(false);
    }
  });

  it("rejects malformed, padded, truncated, and wrong-prefix signatures", async () => {
    const pair = await makeKeyPair();
    const rawBody = new TextEncoder().encode("{}");
    for (const signatureHeader of [
      "sha256=" + "a".repeat(64),
      "ed25519=",
      "ed25519=" + "A".repeat(86) + "=",
      "ed25519=" + "A".repeat(85),
      "ed25519=%%%not-base64url%%%"
    ]) {
      await expect(verifyDataPlaneUsageEd25519Signature({
        rawBody,
        signatureHeader,
        publicKeyRaw: pair.publicKeyRaw,
        context
      })).resolves.toBe(false);
    }
  });

  it("rejects invalid public-key lengths and oversized bodies", async () => {
    await expect(verifyDataPlaneUsageEd25519Signature({
      rawBody: new Uint8Array([1]),
      signatureHeader: "ed25519=" + "A".repeat(86),
      publicKeyRaw: new Uint8Array(31),
      context
    })).resolves.toBe(false);
    expect(() => buildDataPlaneUsageSignatureMessage(
      new Uint8Array(16 * 1024 + 1), context
    )).toThrow("invalid_usage_signature_input");
  });
});
