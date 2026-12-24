import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";
import {
  sha256HexBytes,
  signDataPlaneProvisionerRequest,
  type DataPlaneProvisionerReplayStore
} from "../src/services/data-plane-provisioner-request-auth";
import { buildDataPlaneKeyChallengeMessage } from "../src/services/data-plane-source-lifecycle";
import { createDataPlaneProvisionerReplayStore } from "../src/services/data-plane-provisioner-replay-store";
import {
  handleDataPlaneProvisionerChallengeRequest,
  type DataPlaneProvisionerChallengeHandlerBindings
} from "../src/services/data-plane-provisioner-challenge-handler";

const PROVISIONER_ID = "viran_provisioner_0001";
const PROVISIONER_KEY_ID = "viran_provisioner_key_0001";
const WORKER_ID = "viran_worker_instance_0001";
const SOURCE_ID = "viran_source_instance_0001";
const WORKER_KEY_ID = "viran_worker_signing_key_0001";
const ROUTE = "https://worker.invalid/internal/data-plane/key-challenge";

type TestEnv = { PROVISIONER_REPLAY: DurableObjectNamespace<ProvisionerReplayDO> };
const testEnv = env as typeof env & TestEnv;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - value.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function makeKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicRaw: Uint8Array;
}> {
  const generated = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const privatePkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", generated.publicKey));
  return {
    privateKey: await crypto.subtle.importKey(
      "pkcs8", privatePkcs8, { name: "Ed25519" }, false, ["sign"]
    ),
    publicKey: await crypto.subtle.importKey(
      "raw", publicRaw, { name: "Ed25519" }, false, ["verify"]
    ),
    publicRaw
  };
}

function makeChallenge(nowMs: number) {
  return {
    purpose: "enrollment" as const,
    sourceInstanceId: SOURCE_ID,
    keyId: WORKER_KEY_ID,
    keyVersion: 1,
    expiresAt: nowMs + 120_000,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  };
}

async function setup(options: { replayStore?: DataPlaneProvisionerReplayStore } = {}) {
  const nowMs = Date.now();
  const provisioner = await makeKeyPair();
  const worker = await makeKeyPair();
  const challenge = makeChallenge(nowMs);
  const body = JSON.stringify(challenge);
  const bodySha256 = await sha256HexBytes(new TextEncoder().encode(body));
  const signed = await signDataPlaneProvisionerRequest(provisioner.privateKey, {
    provisionerId: PROVISIONER_ID,
    audienceWorkerId: WORKER_ID,
    method: "POST",
    pathAndQuery: "/internal/data-plane/key-challenge",
    bodySha256
  }, {
    keyId: PROVISIONER_KEY_ID,
    timestampMs: nowMs,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  });
  if (!signed.ok) throw new Error(signed.code);

  const headers = new Headers({
    "content-type": "application/json",
    "x-viran-provisioner-id": PROVISIONER_ID,
    "x-viran-audience-worker-id": WORKER_ID,
    "x-viran-key-id": PROVISIONER_KEY_ID,
    "x-viran-timestamp-ms": String(signed.auth.timestampMs),
    "x-viran-nonce": signed.auth.nonce,
    "x-viran-signature": signed.auth.signature
  });
  const bindings: DataPlaneProvisionerChallengeHandlerBindings = {
    expectedProvisionerId: PROVISIONER_ID,
    expectedAudienceWorkerId: WORKER_ID,
    expectedProvisionerKeyId: PROVISIONER_KEY_ID,
    expectedSourceInstanceId: SOURCE_ID,
    expectedWorkerSigningKeyId: WORKER_KEY_ID,
    expectedWorkerSigningKeyVersion: 1,
    trustedProvisionerPublicKeyRaw: provisioner.publicRaw,
    workerSigningKey: worker.privateKey,
    replayStore: options.replayStore ??
      createDataPlaneProvisionerReplayStore(testEnv.PROVISIONER_REPLAY),
    nowMs: () => nowMs
  };
  return {
    nowMs, challenge, body, headers, bindings,
    workerPublicKey: worker.publicKey,
    provisionerPrivateKey: provisioner.privateKey
  };
}

async function headersForBody(
  input: Awaited<ReturnType<typeof setup>>,
  body: string
): Promise<Headers> {
  const nowMs = input.nowMs;
  const signed = await signDataPlaneProvisionerRequest(input.provisionerPrivateKey, {
    provisionerId: PROVISIONER_ID,
    audienceWorkerId: WORKER_ID,
    method: "POST",
    pathAndQuery: "/internal/data-plane/key-challenge",
    bodySha256: await sha256HexBytes(new TextEncoder().encode(body))
  }, {
    keyId: PROVISIONER_KEY_ID,
    timestampMs: nowMs,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  });
  if (!signed.ok) throw new Error(signed.code);
  const headers = new Headers(input.headers);
  headers.set("x-viran-timestamp-ms", String(signed.auth.timestampMs));
  headers.set("x-viran-nonce", signed.auth.nonce);
  headers.set("x-viran-signature", signed.auth.signature);
  return headers;
}

describe("authenticated Provisioner challenge handler", () => {
  it("authenticates the raw request, claims its nonce, and returns only a valid challenge signature", async () => {
    const input = await setup();
    const response = await handleDataPlaneProvisionerChallengeRequest(
      new Request(ROUTE, { method: "POST", headers: input.headers, body: input.body }),
      input.bindings
    );
    expect(response.status).toBe(200);
    const payload = await response.json() as { signature: string };
    expect(Object.keys(payload)).toEqual(["signature"]);
    const signature = fromBase64Url(payload.signature);
    expect(signature.byteLength).toBe(64);
    const signatureBuffer = new ArrayBuffer(signature.byteLength);
    new Uint8Array(signatureBuffer).set(signature);
    const challengeMessage = buildDataPlaneKeyChallengeMessage(input.challenge);
    const challengeMessageBuffer = new ArrayBuffer(challengeMessage.byteLength);
    new Uint8Array(challengeMessageBuffer).set(challengeMessage);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      input.workerPublicKey,
      signatureBuffer,
      challengeMessageBuffer
    );
    expect(valid).toBe(true);
  });

  it("rejects the same signed request on replay", async () => {
    const input = await setup();
    const makeRequest = () => new Request(ROUTE, {
      method: "POST", headers: input.headers, body: input.body
    });
    const first = await handleDataPlaneProvisionerChallengeRequest(makeRequest(), input.bindings);
    const second = await handleDataPlaneProvisionerChallengeRequest(makeRequest(), input.bindings);
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
  });

  it("rejects a body changed after the Provisioner signed its hash", async () => {
    const input = await setup();
    const response = await handleDataPlaneProvisionerChallengeRequest(
      new Request(ROUTE, { method: "POST", headers: input.headers, body: input.body + " " }),
      input.bindings
    );
    expect(response.status).toBe(401);
  });

  it("fails closed when the durable replay store is unavailable", async () => {
    const unavailable: DataPlaneProvisionerReplayStore = {
      async consume() { throw new Error("storage unavailable"); }
    };
    const input = await setup({ replayStore: unavailable });
    const response = await handleDataPlaneProvisionerChallengeRequest(
      new Request(ROUTE, { method: "POST", headers: input.headers, body: input.body }),
      input.bindings
    );
    expect(response.status).toBe(503);
  });

  it("rejects a validly signed challenge for another source or key version", async () => {
    const input = await setup();
    const otherChallenge = {
      ...input.challenge,
      sourceInstanceId: "viran_other_source_0001"
    };
    const body = JSON.stringify(otherChallenge);
    const headers = await headersForBody(input, body);
    const response = await handleDataPlaneProvisionerChallengeRequest(
      new Request(ROUTE, { method: "POST", headers, body }),
      input.bindings
    );
    expect(response.status).toBe(400);
  });

  it("rejects oversized request bodies before authentication work", async () => {
    const input = await setup();
    const body = "x".repeat(8 * 1024 + 1);
    const response = await handleDataPlaneProvisionerChallengeRequest(
      new Request(ROUTE, { method: "POST", headers: input.headers, body }),
      input.bindings
    );
    expect(response.status).toBe(413);
  });

  it("does not accept another route or HTTP method", async () => {
    const input = await setup();
    const wrongPath = await handleDataPlaneProvisionerChallengeRequest(
      new Request("https://worker.invalid/internal/other", {
        method: "POST", headers: input.headers, body: input.body
      }),
      input.bindings
    );
    const wrongMethod = await handleDataPlaneProvisionerChallengeRequest(
      new Request(ROUTE, { method: "GET" }),
      input.bindings
    );
    expect(wrongPath.status).toBe(404);
    expect(wrongMethod.status).toBe(405);
  });
});
