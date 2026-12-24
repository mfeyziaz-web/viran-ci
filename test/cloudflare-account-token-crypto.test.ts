import { describe, expect, it } from "vitest";
import {
  decryptCloudflareAccountToken,
  encryptCloudflareAccountToken,
  parseCloudflareAccountTokenKeyringJson,
  type CloudflareAccountTokenKey
} from "../src/services/cloudflare-account-token-crypto";

function makeKey(version: number, status: "active" | "verify_only", fill: number): CloudflareAccountTokenKey {
  const bytes = new Uint8Array(32).fill(fill);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return {
    version,
    status,
    secretBase64Url: btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_")
  };
}

const ACCOUNT_ID = "cloudflare-account-crypto-test-001";
const TOKEN = "test-cloudflare-api-token-never-log-this";

describe("account-bound Cloudflare API token encryption", () => {
  it("round-trips the exact token and records the active key version", async () => {
    const key = makeKey(1, "active", 31);
    const encrypted = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [key]);

    expect(encrypted.keyVersion).toBe(1);
    expect(encrypted.ciphertext).not.toContain(TOKEN);
    expect(encrypted.ciphertext.startsWith("cf-token-v1.")).toBe(true);
    await expect(
      decryptCloudflareAccountToken(encrypted.ciphertext, 1, ACCOUNT_ID, [key])
    ).resolves.toBe(TOKEN);
  });

  it("uses a fresh IV for each encryption", async () => {
    const key = makeKey(1, "active", 32);
    const first = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [key]);
    const second = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [key]);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it("rejects cross-account substitution and ciphertext tampering", async () => {
    const key = makeKey(1, "active", 33);
    const encrypted = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [key]);

    await expect(
      decryptCloudflareAccountToken(encrypted.ciphertext, 1, "different-account", [key])
    ).resolves.toBeNull();

    const parts = encrypted.ciphertext.split(".");
    const payload = parts[2];
    parts[2] = (payload[0] === "A" ? "B" : "A") + payload.slice(1);
    await expect(
      decryptCloudflareAccountToken(parts.join("."), 1, ACCOUNT_ID, [key])
    ).resolves.toBeNull();
  });

  it("decrypts verify-only versions but encrypts only with the active key", async () => {
    const oldKey = makeKey(1, "active", 34);
    const oldCiphertext = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [oldKey]);
    const keyring = [
      makeKey(1, "verify_only", 34),
      makeKey(2, "active", 35)
    ];

    const next = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, keyring);
    expect(next.keyVersion).toBe(2);
    await expect(
      decryptCloudflareAccountToken(oldCiphertext.ciphertext, 1, ACCOUNT_ID, keyring)
    ).resolves.toBe(TOKEN);
    await expect(
      decryptCloudflareAccountToken(next.ciphertext, 2, ACCOUNT_ID, keyring)
    ).resolves.toBe(TOKEN);
  });

  it("fails closed for malformed keyrings, unknown versions and invalid account IDs", async () => {
    const active = makeKey(1, "active", 36);
    const duplicate = makeKey(1, "verify_only", 37);

    await expect(
      encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [active, duplicate])
    ).rejects.toThrow("cloudflare_account_token_keyring_invalid");
    await expect(
      encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [{ ...active, secretBase64Url: "short" }])
    ).rejects.toThrow("cloudflare_account_token_keyring_invalid");
    await expect(
      encryptCloudflareAccountToken(TOKEN, "bad account id", [active])
    ).rejects.toThrow("invalid_cloudflare_account_id");

    const encrypted = await encryptCloudflareAccountToken(TOKEN, ACCOUNT_ID, [active]);
    await expect(
      decryptCloudflareAccountToken(encrypted.ciphertext, 2, ACCOUNT_ID, [active])
    ).resolves.toBeNull();
  });

  it("parses a protected versioned keyring without accepting extra fields", () => {
    const active = makeKey(2, "active", 39);
    const old = makeKey(1, "verify_only", 40);
    expect(parseCloudflareAccountTokenKeyringJson(JSON.stringify([old, active]))).toEqual([
      old,
      active
    ]);
    expect(parseCloudflareAccountTokenKeyringJson(JSON.stringify([
      { ...active, unexpected: true }
    ]))).toBeNull();
  });

  it("rejects malformed, duplicate-version, multiple-active and oversized keyrings", () => {
    const active = makeKey(1, "active", 41);
    expect(parseCloudflareAccountTokenKeyringJson("not-json")).toBeNull();
    expect(parseCloudflareAccountTokenKeyringJson("{}")).toBeNull();
    expect(parseCloudflareAccountTokenKeyringJson(JSON.stringify([
      active,
      { ...active, status: "verify_only" }
    ]))).toBeNull();
    expect(parseCloudflareAccountTokenKeyringJson(JSON.stringify([
      active,
      makeKey(2, "active", 42)
    ]))).toBeNull();
    expect(parseCloudflareAccountTokenKeyringJson("x".repeat(32 * 1024 + 1))).toBeNull();
  });

  it("rejects empty and oversized tokens", async () => {
    const key = makeKey(1, "active", 38);
    await expect(encryptCloudflareAccountToken("", ACCOUNT_ID, [key]))
      .rejects.toThrow("invalid_cloudflare_account_token");
    await expect(encryptCloudflareAccountToken(" token ", ACCOUNT_ID, [key]))
      .rejects.toThrow("invalid_cloudflare_account_token");
    await expect(encryptCloudflareAccountToken("token\n", ACCOUNT_ID, [key]))
      .rejects.toThrow("invalid_cloudflare_account_token");
    await expect(encryptCloudflareAccountToken("x".repeat(16 * 1024 + 1), ACCOUNT_ID, [key]))
      .rejects.toThrow("invalid_cloudflare_account_token");
  });
});
