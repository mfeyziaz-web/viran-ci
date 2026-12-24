import { describe, expect, it } from "vitest";
import {
  decryptCredentialPayload,
  encryptCredentialPayload,
  type CredentialCryptoKey
} from "../src/services/credential-crypto";

function makeKey(version: number, status: "active" | "verify_only", fill: number): CredentialCryptoKey {
  const bytes = new Uint8Array(32).fill(fill);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const secretBase64Url = btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return { version, status, secretBase64Url };
}

const CONTEXT = {
  credentialId: "credential-crypto-test-001",
  credentialVersion: 3
};
const PLAINTEXT = JSON.stringify({
  schemaVersion: 1,
  credentialUserId: "123e4567-e89b-12d3-a456-426614174000",
  configText: "vless://123e4567-e89b-12d3-a456-426614174000@edge.example.test:443"
});

describe("versioned AES-GCM credential encryption", () => {
  it("round-trips the exact credential envelope", async () => {
    const key = makeKey(1, "active", 7);
    const encrypted = await encryptCredentialPayload(PLAINTEXT, CONTEXT, [key]);

    expect(encrypted.keyVersion).toBe(1);
    expect(encrypted.ciphertext.startsWith("v1.")).toBe(true);
    await expect(
      decryptCredentialPayload(encrypted.ciphertext, 1, CONTEXT, [key])
    ).resolves.toBe(PLAINTEXT);
  });

  it("uses a fresh random IV for each encryption", async () => {
    const key = makeKey(1, "active", 8);
    const first = await encryptCredentialPayload(PLAINTEXT, CONTEXT, [key]);
    const second = await encryptCredentialPayload(PLAINTEXT, CONTEXT, [key]);

    expect(first.ciphertext).not.toBe(second.ciphertext);
    await expect(
      decryptCredentialPayload(first.ciphertext, 1, CONTEXT, [key])
    ).resolves.toBe(PLAINTEXT);
    await expect(
      decryptCredentialPayload(second.ciphertext, 1, CONTEXT, [key])
    ).resolves.toBe(PLAINTEXT);
  });

  it("rejects ciphertext tampering and row-context substitution", async () => {
    const key = makeKey(1, "active", 9);
    const encrypted = await encryptCredentialPayload(PLAINTEXT, CONTEXT, [key]);
    const parts = encrypted.ciphertext.split(".");
    const final = parts[2];
    parts[2] = (final[0] === "A" ? "B" : "A") + final.slice(1);
    const tampered = parts.join(".");

    await expect(
      decryptCredentialPayload(tampered, 1, CONTEXT, [key])
    ).resolves.toBeNull();
    await expect(
      decryptCredentialPayload(encrypted.ciphertext, 1, {
        ...CONTEXT,
        credentialId: "different-credential"
      }, [key])
    ).resolves.toBeNull();
    await expect(
      decryptCredentialPayload(encrypted.ciphertext, 1, {
        ...CONTEXT,
        credentialVersion: 4
      }, [key])
    ).resolves.toBeNull();
  });

  it("does not fall back when the recorded key version is unavailable", async () => {
    const key = makeKey(1, "active", 10);
    const encrypted = await encryptCredentialPayload(PLAINTEXT, CONTEXT, [key]);

    await expect(
      decryptCredentialPayload(encrypted.ciphertext, 2, CONTEXT, [key])
    ).resolves.toBeNull();
  });

  it("decrypts an old verify-only key while encrypting only with the new active key", async () => {
    const oldKey = makeKey(1, "active", 11);
    const oldCiphertext = await encryptCredentialPayload(PLAINTEXT, CONTEXT, [oldKey]);
    const rotatedKeys = [
      makeKey(1, "verify_only", 11),
      makeKey(2, "active", 12)
    ];

    const newCiphertext = await encryptCredentialPayload(PLAINTEXT, CONTEXT, rotatedKeys);
    expect(newCiphertext.keyVersion).toBe(2);
    await expect(
      decryptCredentialPayload(oldCiphertext.ciphertext, 1, CONTEXT, rotatedKeys)
    ).resolves.toBe(PLAINTEXT);
    await expect(
      decryptCredentialPayload(newCiphertext.ciphertext, 2, CONTEXT, rotatedKeys)
    ).resolves.toBe(PLAINTEXT);
  });

  it("rejects malformed keyrings and oversized plaintext", async () => {
    const active = makeKey(1, "active", 13);
    const secondActive = makeKey(2, "active", 14);

    await expect(
      encryptCredentialPayload(PLAINTEXT, CONTEXT, [active, secondActive])
    ).rejects.toThrow("credential_keyring_invalid");
    await expect(
      encryptCredentialPayload(PLAINTEXT, CONTEXT, [
        { ...active, secretBase64Url: "short" }
      ])
    ).rejects.toThrow("credential_keyring_invalid");
    await expect(
      encryptCredentialPayload("x".repeat(16 * 1024 + 1), CONTEXT, [active])
    ).rejects.toThrow("credential_plaintext_too_large");
  });
});
