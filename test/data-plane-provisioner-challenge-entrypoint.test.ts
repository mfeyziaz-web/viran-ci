import { env } from "cloudflare:workers";
import worker from "../src/index";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";
import { dataPlaneSigningKeyBindingName } from "../src/services/cloudflare-worker-data-plane-signing-key-api";
import {
  buildDataPlaneKeyChallengeMessage
} from "../src/services/data-plane-source-lifecycle";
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

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - base64.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

function ownedBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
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

describe("VIRAN Provisioner challenge Worker entrypoint integration", () => {
  it("authenticates through the gated Worker route and returns a verifiable challenge signature", async () => {
    const nowMs = Date.now();
    const provisioner = await makeKeyPair();
    const workerKeys = await makeKeyPair();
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
    expect(signed.ok).toBe(true);
    if (!signed.ok) return;

    const headers = new Headers({
      "content-type": "application/json",
      "x-viran-provisioner-id": PROVISIONER_ID,
      "x-viran-audience-worker-id": WORKER_ID,
      "x-viran-key-id": PROVISIONER_KEY_ID,
      "x-viran-timestamp-ms": String(signed.auth.timestampMs),
      "x-viran-nonce": signed.auth.nonce,
      "x-viran-signature": signed.auth.signature
    });

    const response = await worker.fetch(
      new Request(ROUTE, { method: "POST", headers, body }),
      {
        VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED: "true",
        VIRAN_DP_PROVISIONER_ID: PROVISIONER_ID,
        VIRAN_DP_PROVISIONER_KEY_ID: PROVISIONER_KEY_ID,
        VIRAN_DP_PROVISIONER_PUBLIC_KEY: toBase64Url(provisioner.publicRaw),
        VIRAN_DP_AUDIENCE_WORKER_ID: WORKER_ID,
        VIRAN_DP_SOURCE_INSTANCE_ID: SOURCE_ID,
        VIRAN_DP_WORKER_SIGNING_KEY_ID: WORKER_KEY_ID,
        VIRAN_DP_WORKER_SIGNING_KEY_VERSION: "1",
        PROVISIONER_REPLAY: testEnv.PROVISIONER_REPLAY,
        [bindingName]: workerKeys.privateKey
      }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json() as { signature: string };
    expect(Object.keys(payload)).toEqual(["signature"]);
    const signature = fromBase64Url(payload.signature);
    expect(signature.byteLength).toBe(64);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      workerKeys.publicKey,
      ownedBuffer(signature),
      ownedBuffer(buildDataPlaneKeyChallengeMessage(challenge))
    );
    expect(valid).toBe(true);
  });
});
