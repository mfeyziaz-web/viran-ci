import { describe, expect, it } from "vitest";
import {
  sha256HexBytes,
  signDataPlaneProvisionerRequest,
  verifyDataPlaneProvisionerRequest,
  type DataPlaneProvisionerReplayStore,
  type DataPlaneProvisionerRequest,
  type DataPlaneProvisionerRequestAuth
} from "../src/services/data-plane-provisioner-request-auth";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function makeProvisionerKeys(): Promise<CryptoKeyPair> {
  const generated = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"]
  ) as CryptoKeyPair;
  const privatePkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
  const publicRaw = await crypto.subtle.exportKey("raw", generated.publicKey);
  return {
    privateKey: await crypto.subtle.importKey(
      "pkcs8", privatePkcs8, { name: "Ed25519" }, false, ["sign"]
    ),
    publicKey: await crypto.subtle.importKey(
      "raw", publicRaw, { name: "Ed25519" }, false, ["verify"]
    )
  };
}

function nonce(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function request(bodySha256: string): DataPlaneProvisionerRequest {
  return {
    provisionerId: "viran_provisioner_0001",
    audienceWorkerId: "worker_instance_000001",
    method: "POST",
    pathAndQuery: "/internal/data-plane/key-challenge?version=1",
    bodySha256
  };
}

function replayStore(): DataPlaneProvisionerReplayStore & { calls: number } {
  const seen = new Set<string>();
  return {
    calls: 0,
    async consume(input) {
      this.calls += 1;
      const key = input.provisionerId + ":" + input.audienceWorkerId + ":" +
        input.keyId + ":" + input.nonce;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }
  };
}

async function signedRequest(
  keys: CryptoKeyPair,
  nowMs: number,
  body: Uint8Array
): Promise<{ request: DataPlaneProvisionerRequest; auth: DataPlaneProvisionerRequestAuth }> {
  const req = request(await sha256HexBytes(body));
  const result = await signDataPlaneProvisionerRequest(keys.privateKey, req, {
    keyId: "provisioner_signing_key_0001",
    timestampMs: nowMs,
    nonce: nonce()
  });
  if (!result.ok) throw new Error(result.code);
  return { request: req, auth: result.auth };
}

describe("Data Plane Provisioner request authentication", () => {
  it("verifies the exact signed request and atomically claims its nonce", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const body = new TextEncoder().encode(JSON.stringify({ challengeId: "challenge_12345678" }));
    const signed = await signedRequest(keys, nowMs, body);
    const store = replayStore();

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.publicKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      replayStore: store
    })).resolves.toEqual({ ok: true });
    expect(store.calls).toBe(1);
  });

  it("rejects changes to method, path, body hash, or target Worker", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const signed = await signedRequest(keys, nowMs, new TextEncoder().encode("body"));
    const mutations: DataPlaneProvisionerRequest[] = [
      { ...signed.request, method: "GET" },
      { ...signed.request, pathAndQuery: "/internal/other" },
      { ...signed.request, bodySha256: "a".repeat(64) },
      { ...signed.request, audienceWorkerId: "worker_instance_000002" }
    ];

    for (const changed of mutations) {
      const store = replayStore();
      await expect(verifyDataPlaneProvisionerRequest({
        trustedKey: keys.publicKey,
        request: changed,
        auth: signed.auth,
        expectedProvisionerId: signed.request.provisionerId,
        expectedAudienceWorkerId: signed.request.audienceWorkerId,
        expectedKeyId: signed.auth.keyId,
        nowMs,
        replayStore: store
      })).resolves.toMatchObject({ ok: false });
      expect(store.calls).toBe(0);
    }
  });

  it("rejects expired requests before consuming a nonce", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const signed = await signedRequest(keys, nowMs - 60_000, new Uint8Array());
    const store = replayStore();

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.publicKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      maxClockSkewMs: 10_000,
      replayStore: store
    })).resolves.toEqual({ ok: false, code: "request_expired" });
    expect(store.calls).toBe(0);
  });

  it("retains a nonce for the full acceptance horizon from first receipt", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const signed = await signedRequest(keys, nowMs - 10_000, new Uint8Array());
    let capturedExpiry = 0;
    const store: DataPlaneProvisionerReplayStore = {
      async consume(input) {
        capturedExpiry = input.expiresAtMs;
        return true;
      }
    };

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.publicKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      maxClockSkewMs: 120_000,
      replayStore: store
    })).resolves.toEqual({ ok: true });
    expect(capturedExpiry).toBe(nowMs + 240_000);
  });

  it("rejects replayed requests using the key ID and nonce pair", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const signed = await signedRequest(keys, nowMs, new TextEncoder().encode("body"));
    const store = replayStore();
    const input = {
      trustedKey: keys.publicKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      replayStore: store
    };

    await expect(verifyDataPlaneProvisionerRequest(input)).resolves.toEqual({ ok: true });
    await expect(verifyDataPlaneProvisionerRequest(input)).resolves.toEqual({
      ok: false,
      code: "replay_detected"
    });
    expect(store.calls).toBe(2);
  });

  it("fails closed when the durable replay store is unavailable", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const signed = await signedRequest(keys, nowMs, new Uint8Array());

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.publicKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      replayStore: { async consume() { throw new Error("storage unavailable"); } }
    })).resolves.toEqual({ ok: false, code: "replay_store_unavailable" });
  });

  it("rejects malformed envelopes and an untrusted key shape", async () => {
    const keys = await makeProvisionerKeys();
    const nowMs = 1_900_000_000_000;
    const signed = await signedRequest(keys, nowMs, new Uint8Array());
    const store = replayStore();

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.publicKey,
      request: { ...signed.request, pathAndQuery: "//attacker.example/path" },
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      replayStore: store
    })).resolves.toEqual({ ok: false, code: "invalid_request" });

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.publicKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: "another_provisioner_key_0001",
      nowMs,
      replayStore: store
    })).resolves.toEqual({ ok: false, code: "invalid_request" });

    await expect(verifyDataPlaneProvisionerRequest({
      trustedKey: keys.privateKey,
      request: signed.request,
      auth: signed.auth,
      expectedProvisionerId: signed.request.provisionerId,
      expectedAudienceWorkerId: signed.request.audienceWorkerId,
      expectedKeyId: signed.auth.keyId,
      nowMs,
      replayStore: store
    })).resolves.toEqual({ ok: false, code: "invalid_trusted_key" });
    expect(store.calls).toBe(0);
  });
});
