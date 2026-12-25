import { describe, expect, it } from "vitest";
import {
  decryptCommerceCredentialIntent,
  encryptCommerceCredentialIntent,
  parseCommerceCredentialIntentKeyring,
  type CommerceCredentialIntentIdentity,
  type CommerceCredentialIntentKey,
  type CommerceCredentialIntentPayload
} from "../src/services/commerce-credential-intent-crypto";

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_");
}
const secret = base64Url(crypto.getRandomValues(new Uint8Array(32)));
const keys: readonly CommerceCredentialIntentKey[] = [
  { version: 3, secretBase64Url: secret, status: "active" }
];
const identity: CommerceCredentialIntentIdentity = {
  intentId: "intent-1",
  jobId: "job-1",
  subscriptionId: "subscription-1",
  assignmentId: "assignment-1",
  workerId: "worker-1",
  endpointRevision: "endpoint-revision-1"
};
const payload: CommerceCredentialIntentPayload = {
  credentialUserId: "123e4567-e89b-12d3-a456-426614174000",
  configText: "vless://123e4567-e89b-12d3-a456-426614174000@edge.example.test:443?security=tls&type=ws#Customer"
};

describe("encrypted commerce credential issuance intent", () => {
  it("parses a strict keyring and rejects malformed or ambiguous keyrings", () => {
    expect(parseCommerceCredentialIntentKeyring(JSON.stringify(keys))).toHaveLength(1);
    expect(parseCommerceCredentialIntentKeyring("{")).toBeNull();
    expect(parseCommerceCredentialIntentKeyring(JSON.stringify([
      { ...keys[0], unexpected: true }
    ]))).toBeNull();
    expect(parseCommerceCredentialIntentKeyring(JSON.stringify([
      keys[0], { ...keys[0], version: 4 }
    ]))).toBeNull();
    expect(parseCommerceCredentialIntentKeyring(JSON.stringify([
      { ...keys[0], status: "verify_only" }
    ]))).toBeNull();
    expect(parseCommerceCredentialIntentKeyring(JSON.stringify([
      { ...keys[0], secretBase64Url: "AA" }
    ]))).toBeNull();
  });

  it("encrypts and replays the exact config using the declared key version", async () => {
    const encrypted = await encryptCommerceCredentialIntent(identity, payload, keys);
    expect(encrypted.keyVersion).toBe(3);
    expect(encrypted.ciphertext).not.toContain(payload.configText);
    expect(await decryptCommerceCredentialIntent(identity, encrypted, keys)).toEqual(payload);
  });

  it("binds ciphertext to every immutable identity field", async () => {
    const encrypted = await encryptCommerceCredentialIntent(identity, payload, keys);
    expect(await decryptCommerceCredentialIntent({
      ...identity, assignmentId: "different-assignment"
    }, encrypted, keys)).toBeNull();
    expect(await decryptCommerceCredentialIntent({
      ...identity, endpointRevision: "different-revision"
    }, encrypted, keys)).toBeNull();
    expect(await decryptCommerceCredentialIntent({
      ...identity, jobId: "different-job"
    }, encrypted, keys)).toBeNull();
  });

  it("supports decrypting an old intent with a verify-only key", async () => {
    const encrypted = await encryptCommerceCredentialIntent(identity, payload, keys);
    const rotated: readonly CommerceCredentialIntentKey[] = [
      { version: 4, secretBase64Url: base64Url(crypto.getRandomValues(new Uint8Array(32))), status: "active" },
      { ...keys[0], status: "verify_only" }
    ];
    expect(await decryptCommerceCredentialIntent(identity, encrypted, rotated)).toEqual(payload);
  });

  it("fails closed on ciphertext tampering, wrong key version, and malformed payload", async () => {
    const encrypted = await encryptCommerceCredentialIntent(identity, payload, keys);
    expect(await decryptCommerceCredentialIntent(identity, {
      ...encrypted, ciphertext: encrypted.ciphertext.slice(0, -2) + "AA"
    }, keys)).toBeNull();
    expect(await decryptCommerceCredentialIntent(identity, {
      ...encrypted, keyVersion: 99
    }, keys)).toBeNull();
  });

  it("rejects oversized or malformed plaintext before encryption", async () => {
    await expect(encryptCommerceCredentialIntent(identity, {
      ...payload, configText: "x".repeat(16 * 1024 + 1)
    }, keys)).rejects.toThrow("commerce_credential_intent_invalid_input");
    await expect(encryptCommerceCredentialIntent({
      ...identity, workerId: ""
    }, payload, keys)).rejects.toThrow("commerce_credential_intent_invalid_input");
  });
});
