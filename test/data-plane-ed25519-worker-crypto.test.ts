import { describe, expect, it } from "vitest";

const encoder = new TextEncoder();

describe("Worker Web Crypto Ed25519 capability", () => {
  it("generates, exports, imports, signs and verifies a source-bound report", async () => {
    const generated = await crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"]
    ) as CryptoKeyPair;

    const publicKeyRaw = await crypto.subtle.exportKey("raw", generated.publicKey);
    const privateKeyPkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey);

    expect(publicKeyRaw.byteLength).toBe(32);
    expect(privateKeyPkcs8.byteLength).toBeGreaterThan(32);

    const importedPublicKey = await crypto.subtle.importKey(
      "raw",
      publicKeyRaw,
      { name: "Ed25519" },
      true,
      ["verify"]
    );
    const importedPrivateKey = await crypto.subtle.importKey(
      "pkcs8",
      privateKeyPkcs8,
      { name: "Ed25519" },
      true,
      ["sign"]
    );

    const body = encoder.encode(JSON.stringify({
      schemaVersion: 1,
      sourceInstanceId: "source-instance-test-01",
      keyVersion: 1,
      sequenceNumber: 1,
      bytesUp: 17,
      bytesDown: 29
    }));
    const signature = await crypto.subtle.sign(
      { name: "Ed25519" },
      importedPrivateKey,
      body
    );

    await expect(crypto.subtle.verify(
      { name: "Ed25519" },
      importedPublicKey,
      signature,
      body
    )).resolves.toBe(true);

    const tamperedBody = body.slice();
    tamperedBody[tamperedBody.length - 1] ^= 1;
    await expect(crypto.subtle.verify(
      { name: "Ed25519" },
      importedPublicKey,
      signature,
      tamperedBody
    )).resolves.toBe(false);

    const tamperedSignature = new Uint8Array(signature.slice(0));
    tamperedSignature[0] ^= 1;
    await expect(crypto.subtle.verify(
      { name: "Ed25519" },
      importedPublicKey,
      tamperedSignature,
      body
    )).resolves.toBe(false);
  });
});
