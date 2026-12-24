import { describe, expect, it } from "vitest";

const encoder = new TextEncoder();
const DOMAIN = encoder.encode("VIRAN-DP-USAGE-V1\0");

type MockSecretBinding = {
  get(name: string): string | undefined;
};

type PublicKeyRecord = {
  sourceInstanceId: string;
  keyId: string;
  keyVersion: number;
  publicKey: Uint8Array;
  status: "active" | "verify_only" | "revoked";
};

class MockSecretStore implements MockSecretBinding {
  private readonly values = new Map<string, string>();

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  put(name: string, value: string): void {
    this.values.set(name, value);
  }

  delete(name: string): void {
    this.values.delete(name);
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const result = new Uint8Array(left.length + right.length);
  result.set(left, 0);
  result.set(right, left.length);
  return result;
}

async function provisionMockSource(
  sourceInstanceId: string,
  keyId: string,
  keyVersion: number,
  secrets: MockSecretStore
): Promise<PublicKeyRecord> {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"]
  ) as CryptoKeyPair;
  const privatePkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));

  // Simulates the value written to a Worker Secret. This is not a Cloudflare API call.
  secrets.put("VIRAN_DP_SIGNING_PRIVATE_KEY", toBase64Url(privatePkcs8));

  return {
    sourceInstanceId,
    keyId,
    keyVersion,
    publicKey: publicRaw,
    status: "active"
  };
}

async function signAsWorker(
  secrets: MockSecretBinding,
  body: Uint8Array
): Promise<Uint8Array> {
  const encoded = secrets.get("VIRAN_DP_SIGNING_PRIVATE_KEY");
  if (!encoded) throw new Error("signing_secret_unavailable");

  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    asArrayBuffer(fromBase64Url(encoded)),
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign(
    { name: "Ed25519" },
    privateKey,
    asArrayBuffer(concatBytes(DOMAIN, body))
  ));
}

async function verifyFromRegistry(
  record: PublicKeyRecord,
  sourceInstanceId: string,
  keyId: string,
  keyVersion: number,
  body: Uint8Array,
  signature: Uint8Array
): Promise<boolean> {
  if (record.status === "revoked") return false;
  if (record.sourceInstanceId !== sourceInstanceId) return false;
  if (record.keyId !== keyId || record.keyVersion !== keyVersion) return false;

  const publicKey = await crypto.subtle.importKey(
    "raw",
    asArrayBuffer(record.publicKey),
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify(
    { name: "Ed25519" },
    publicKey,
    asArrayBuffer(signature),
    asArrayBuffer(concatBytes(DOMAIN, body))
  );
}

describe("Data Plane Ed25519 key custody lifecycle (local mock)", () => {
  it("keeps signing identity across a simulated Worker restart", async () => {
    const secrets = new MockSecretStore();
    const registryRecord = await provisionMockSource(
      "source-restart-test",
      "key-restart-v1",
      1,
      secrets
    );
    const body = encoder.encode(JSON.stringify({
      schemaVersion: 1,
      sourceInstanceId: registryRecord.sourceInstanceId,
      keyId: registryRecord.keyId,
      keyVersion: registryRecord.keyVersion,
      sequenceNumber: 1,
      bytesUp: 11,
      bytesDown: 19
    }));

    // A new runtime instance receives the same binding value after restart.
    const restartedWorker = { secrets };
    const signature = await signAsWorker(restartedWorker.secrets, body);

    await expect(verifyFromRegistry(
      registryRecord,
      registryRecord.sourceInstanceId,
      registryRecord.keyId,
      registryRecord.keyVersion,
      body,
      signature
    )).resolves.toBe(true);
  });

  it("fails closed when the private-key Secret is absent", async () => {
    const secrets = new MockSecretStore();
    await expect(signAsWorker(secrets, encoder.encode("report")))
      .rejects.toThrow("signing_secret_unavailable");
  });

  it("uses a distinct private key for each Source Instance", async () => {
    const firstSecrets = new MockSecretStore();
    const secondSecrets = new MockSecretStore();
    const first = await provisionMockSource("source-a", "key-a-v1", 1, firstSecrets);
    const second = await provisionMockSource("source-b", "key-b-v1", 1, secondSecrets);
    const body = encoder.encode("same-report-body");
    const signature = await signAsWorker(firstSecrets, body);

    await expect(verifyFromRegistry(
      second,
      second.sourceInstanceId,
      second.keyId,
      second.keyVersion,
      body,
      signature
    )).resolves.toBe(false);
    expect(toBase64Url(first.publicKey)).not.toBe(toBase64Url(second.publicKey));
  });

  it("supports rotation, old-key verification, and immediate revocation", async () => {
    const oldSecrets = new MockSecretStore();
    const newSecrets = new MockSecretStore();
    const oldKey = await provisionMockSource(
      "source-rotation-test",
      "key-rotation-v1",
      1,
      oldSecrets
    );
    const newKey = await provisionMockSource(
      "source-rotation-test",
      "key-rotation-v2",
      2,
      newSecrets
    );
    const body = encoder.encode("lease-pinned-to-v1");
    const oldSignature = await signAsWorker(oldSecrets, body);

    // During normal rotation, the old public key remains verify-only for pinned leases.
    const verifyOnlyOld = { ...oldKey, status: "verify_only" as const };
    await expect(verifyFromRegistry(
      verifyOnlyOld,
      oldKey.sourceInstanceId,
      oldKey.keyId,
      oldKey.keyVersion,
      body,
      oldSignature
    )).resolves.toBe(true);

    // A new key cannot verify an old key's signature.
    await expect(verifyFromRegistry(
      newKey,
      newKey.sourceInstanceId,
      newKey.keyId,
      newKey.keyVersion,
      body,
      oldSignature
    )).resolves.toBe(false);

    // Emergency revocation rejects even a previously pinned key.
    const revokedOld = { ...oldKey, status: "revoked" as const };
    await expect(verifyFromRegistry(
      revokedOld,
      oldKey.sourceInstanceId,
      oldKey.keyId,
      oldKey.keyVersion,
      body,
      oldSignature
    )).resolves.toBe(false);
  });

  it("rejects source, key-version, payload, and signature substitution", async () => {
    const secrets = new MockSecretStore();
    const record = await provisionMockSource(
      "source-envelope-test",
      "key-envelope-v1",
      1,
      secrets
    );
    const body = encoder.encode("immutable-raw-body");
    const signature = await signAsWorker(secrets, body);

    await expect(verifyFromRegistry(
      record, "another-source", record.keyId, record.keyVersion, body, signature
    )).resolves.toBe(false);
    await expect(verifyFromRegistry(
      record, record.sourceInstanceId, record.keyId, 2, body, signature
    )).resolves.toBe(false);
    await expect(verifyFromRegistry(
      record, record.sourceInstanceId, record.keyId, record.keyVersion,
      encoder.encode("tampered-body"), signature
    )).resolves.toBe(false);

    const alteredSignature = signature.slice();
    alteredSignature[0] ^= 1;
    await expect(verifyFromRegistry(
      record, record.sourceInstanceId, record.keyId, record.keyVersion,
      body, alteredSignature
    )).resolves.toBe(false);
  });
});
