import { describe, expect, it } from "vitest";
import { verifyDataPlaneUsageEd25519Signature } from "../src/services/data-plane-usage-ed25519-signature";

const rawBody = new TextEncoder().encode("{\"batchId\":\"batch-1\"}");
const signatureHeader = "ed25519=" + "A".repeat(86);
const context = {
  sourceInstanceId: "source-instance-0001",
  keyId: "signing-key-0001",
  keyVersion: 1,
  leaseId: "lease-00000001"
};
const validPrimeOrderPublicKey = Uint8Array.from(
  "5866666666666666666666666666666666666666666666666666666666666666".match(/.{2}/g) ?? [],
  byte => Number.parseInt(byte, 16)
);

describe("Ed25519 Usage signature primitive input guards", () => {
  it.each([
    ["non-Uint8Array body", { rawBody: "not-bytes" }],
    ["oversized body", { rawBody: new Uint8Array(16 * 1024 + 1) }]
  ])("returns false for %s without throwing", async (_label, override) => {
    const input = {
      signatureHeader,
      publicKeyRaw: validPrimeOrderPublicKey,
      context,
      ...override
    };
    await expect(verifyDataPlaneUsageEd25519Signature(
      input as Parameters<typeof verifyDataPlaneUsageEd25519Signature>[0]
    )).resolves.toBe(false);
  });

  it.each([
    ["empty Source ID", { sourceInstanceId: "" }],
    ["oversized Source ID", { sourceInstanceId: "s".repeat(129) }],
    ["empty key ID", { keyId: "" }],
    ["oversized Lease ID", { leaseId: "l".repeat(129) }],
    ["zero key version", { keyVersion: 0 }],
    ["fractional key version", { keyVersion: 1.5 }],
    ["unsafe key version", { keyVersion: Number.MAX_SAFE_INTEGER + 1 }]
  ])("returns false for malformed signed context: %s", async (_label, override) => {
    await expect(verifyDataPlaneUsageEd25519Signature({
      rawBody,
      signatureHeader,
      publicKeyRaw: validPrimeOrderPublicKey,
      context: { ...context, ...override }
    } as Parameters<typeof verifyDataPlaneUsageEd25519Signature>[0]))
      .resolves.toBe(false);
  });

  it.each([
    ["non-Uint8Array key", "not-key"],
    ["wrong key length", new Uint8Array(31)],
    ["identity point", Uint8Array.from([
      1, ...new Array(31).fill(0)
    ])]
  ])("returns false for invalid public-key material: %s", async (_label, publicKeyRaw) => {
    await expect(verifyDataPlaneUsageEd25519Signature({
      rawBody,
      signatureHeader,
      publicKeyRaw,
      context
    } as Parameters<typeof verifyDataPlaneUsageEd25519Signature>[0]))
      .resolves.toBe(false);
  });

  it("rejects a canonical-length but cryptographically invalid all-zero signature", async () => {
    await expect(verifyDataPlaneUsageEd25519Signature({
      rawBody,
      signatureHeader,
      publicKeyRaw: validPrimeOrderPublicKey,
      context
    })).resolves.toBe(false);
  });
});
