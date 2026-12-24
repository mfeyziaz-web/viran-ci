import { env } from "cloudflare:workers";
import worker from "../src/index";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";
import { dataPlaneSigningKeyBindingName } from "../src/services/cloudflare-worker-data-plane-signing-key-api";
import {
  sha256HexBytes,
  signDataPlaneProvisionerRequest
} from "../src/services/data-plane-provisioner-request-auth";

type TestEnv = { PROVISIONER_REPLAY: DurableObjectNamespace<ProvisionerReplayDO> };
const testEnv = env as typeof env & TestEnv;

const PROVISIONER_ID = "viran_provisioner_0001";
const PROVISIONER_KEY_ID = "viran_provisioner_key_0001";
const WORKER_ID = "viran_worker_instance_0001";
const SOURCE_ID = "viran_source_instance_0001";
const WORKER_KEY_ID = "viran_worker_signing_key_0001";
const ROUTE = "https://viran.test/internal/data-plane/key-challenge";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

async function makeKeyPair(): Promise<{
  privateKey: CryptoKey;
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
    publicRaw
  };
}

async function fixture() {
  const nowMs = Date.now();
  const provisioner = await makeKeyPair();
  const workerSigning = await makeKeyPair();
  const bindingName = await dataPlaneSigningKeyBindingName(WORKER_KEY_ID);
  const challenge = {
    purpose: "enrollment" as const,
    sourceInstanceId: SOURCE_ID,
    keyId: WORKER_KEY_ID,
    keyVersion: 1,
    expiresAt: nowMs + 120_000,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  };
  const body = JSON.stringify(challenge);
  const signed = await signDataPlaneProvisionerRequest(provisioner.privateKey, {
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

  const headers = new Headers({
    "content-type": "application/json",
    "x-viran-provisioner-id": PROVISIONER_ID,
    "x-viran-audience-worker-id": WORKER_ID,
    "x-viran-key-id": PROVISIONER_KEY_ID,
    "x-viran-timestamp-ms": String(signed.auth.timestampMs),
    "x-viran-nonce": signed.auth.nonce,
    "x-viran-signature": signed.auth.signature
  });
  const bindings = {
    VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED: "true",
    VIRAN_DP_PROVISIONER_ID: PROVISIONER_ID,
    VIRAN_DP_PROVISIONER_KEY_ID: PROVISIONER_KEY_ID,
    VIRAN_DP_PROVISIONER_PUBLIC_KEY: toBase64Url(provisioner.publicRaw),
    VIRAN_DP_AUDIENCE_WORKER_ID: WORKER_ID,
    VIRAN_DP_SOURCE_INSTANCE_ID: SOURCE_ID,
    VIRAN_DP_WORKER_SIGNING_KEY_ID: WORKER_KEY_ID,
    VIRAN_DP_WORKER_SIGNING_KEY_VERSION: "1",
    PROVISIONER_REPLAY: testEnv.PROVISIONER_REPLAY,
    [bindingName]: workerSigning.privateKey
  };
  const request = (requestHeaders = headers) => new Request(ROUTE, {
    method: "POST",
    headers: requestHeaders,
    body
  });
  return { headers, bindings, request };
}

describe("VIRAN Provisioner challenge Worker entrypoint security integration", () => {
  it("rejects a replayed signed request at the Worker entrypoint", async () => {
    const input = await fixture();
    const first = await worker.fetch(input.request(), input.bindings);
    const second = await worker.fetch(input.request(), input.bindings);
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "replay_detected" });
  });

  it("rejects an invalid Provisioner signature at the Worker entrypoint", async () => {
    const input = await fixture();
    const headers = new Headers(input.headers);
    const signature = headers.get("x-viran-signature");
    if (!signature) throw new Error("missing test signature");
    headers.set("x-viran-signature", (signature[0] === "A" ? "B" : "A") + signature.slice(1));
    const response = await worker.fetch(input.request(headers), input.bindings);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  it("fails closed when the Worker signing secret binding is absent", async () => {
    const input = await fixture();
    const bindings = { ...input.bindings };
    const secretBindingName = await dataPlaneSigningKeyBindingName(WORKER_KEY_ID);
    delete (bindings as Record<string, unknown>)[secretBindingName];
    const response = await worker.fetch(input.request(), bindings);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "service_unavailable" });
  });
});
