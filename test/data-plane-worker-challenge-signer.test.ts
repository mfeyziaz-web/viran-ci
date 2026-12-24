import { describe, expect, it } from "vitest";
import { signDataPlaneWorkerChallenge } from "../src/services/data-plane-worker-challenge-signer";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

async function makeKeyPair(): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey(
    { name: "Ed25519" },
    false,
    ["sign", "verify"]
  ) as CryptoKeyPair;
}

function challenge() {
  return {
    purpose: "enrollment" as const,
    sourceInstanceId: "source_instance_123456",
    keyId: "signing_key_123456",
    keyVersion: 1,
    expiresAt: 1_900_000_000_000,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  };
}

describe("Data Plane Worker challenge signer", () => {
  it("signs the exact lifecycle challenge using a non-extractable sign-only key", async () => {
    const pair = await makeKeyPair();
    const input = challenge();
    const result = await signDataPlaneWorkerChallenge(pair.privateKey, input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.signature).toMatch(/^[A-Za-z0-9_-]{86}$/);

    const signature = Uint8Array.from(
      atob(result.signature.replace(/-/g, "+").replace(/_/g, "/") + "=="),
      character => character.charCodeAt(0)
    );
    const message = new TextEncoder().encode(
      "VIRAN-DP-KEY-CHALLENGE-V1\0" +
      JSON.stringify([
        1,
        input.purpose,
        input.sourceInstanceId,
        input.keyId,
        input.keyVersion,
        input.expiresAt,
        input.nonce
      ])
    );
    await expect(crypto.subtle.verify(
      { name: "Ed25519" },
      pair.publicKey,
      asArrayBuffer(signature),
      asArrayBuffer(message)
    )).resolves.toBe(true);
  });

  it("rejects malformed or non-canonical challenge input before signing", async () => {
    const pair = await makeKeyPair();
    const valid = challenge();
    const invalidCases = [
      { ...valid, purpose: "other" },
      { ...valid, sourceInstanceId: "short" },
      { ...valid, keyId: "short" },
      { ...valid, keyVersion: 0 },
      { ...valid, expiresAt: Number.NaN },
      { ...valid, nonce: "not-a-nonce" },
      { ...valid, nonce: valid.nonce + "=" }
    ];

    for (const input of invalidCases) {
      await expect(signDataPlaneWorkerChallenge(
        pair.privateKey,
        input as Parameters<typeof signDataPlaneWorkerChallenge>[1]
      )).resolves.toEqual({ ok: false, code: "invalid_challenge" });
    }
  });

  it("rejects a public verify key and a private key with broader usages", async () => {
    const pair = await makeKeyPair();
    const input = challenge();
    await expect(signDataPlaneWorkerChallenge(pair.publicKey, input))
      .resolves.toEqual({ ok: false, code: "invalid_signing_key" });

    const extractablePair = await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"]
    ) as CryptoKeyPair;
    await expect(signDataPlaneWorkerChallenge(extractablePair.privateKey, input))
      .resolves.toEqual({ ok: false, code: "invalid_signing_key" });
  });

  it("supports rotation challenges with the same fixed signed tuple contract", async () => {
    const pair = await makeKeyPair();
    const input = { ...challenge(), purpose: "rotation" as const, keyVersion: 2 };
    const result = await signDataPlaneWorkerChallenge(pair.privateKey, input);
    expect(result.ok).toBe(true);
  });
});
