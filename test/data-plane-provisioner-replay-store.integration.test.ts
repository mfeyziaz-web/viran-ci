import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";
import {
  sha256HexBytes,
  signDataPlaneProvisionerRequest,
  verifyDataPlaneProvisionerRequest,
  type DataPlaneProvisionerRequest
} from "../src/services/data-plane-provisioner-request-auth";
import { createDataPlaneProvisionerReplayStore } from "../src/services/data-plane-provisioner-replay-store";

type ReplayTestEnv = {
  PROVISIONER_REPLAY: DurableObjectNamespace<ProvisionerReplayDO>;
};
const replayEnv = env as typeof env & ReplayTestEnv;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function makeKeys(): Promise<CryptoKeyPair> {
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

async function makeVerificationInput() {
  const keys = await makeKeys();
  const nowMs = Date.now();
  const request: DataPlaneProvisionerRequest = {
    provisionerId: "viran_provisioner_0001",
    audienceWorkerId: "worker_instance_000001",
    method: "POST",
    pathAndQuery: "/internal/data-plane/key-challenge",
    bodySha256: await sha256HexBytes(new Uint8Array())
  };
  const signed = await signDataPlaneProvisionerRequest(keys.privateKey, request, {
    keyId: "provisioner_signing_key_0001",
    timestampMs: nowMs,
    nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
  });
  if (!signed.ok) throw new Error(signed.code);

  return {
    trustedKey: keys.publicKey,
    request,
    auth: signed.auth,
    expectedProvisionerId: request.provisionerId,
    expectedAudienceWorkerId: request.audienceWorkerId,
    expectedKeyId: signed.auth.keyId,
    nowMs,
    maxClockSkewMs: 30_000
  };
}

describe("Provisioner verifier + Durable Object replay store integration", () => {
  it("uses the same trusted replay namespace across independently created adapters", async () => {
    const input = await makeVerificationInput();
    const firstStore = createDataPlaneProvisionerReplayStore(replayEnv.PROVISIONER_REPLAY);
    const secondStore = createDataPlaneProvisionerReplayStore(replayEnv.PROVISIONER_REPLAY);

    await expect(verifyDataPlaneProvisionerRequest({
      ...input,
      replayStore: firstStore
    })).resolves.toEqual({ ok: true });

    await expect(verifyDataPlaneProvisionerRequest({
      ...input,
      replayStore: secondStore
    })).resolves.toEqual({ ok: false, code: "replay_detected" });
  });

  it("allows exactly one verifier to win concurrent duplicate requests", async () => {
    const input = await makeVerificationInput();
    const results = await Promise.all(Array.from({ length: 20 }, () =>
      verifyDataPlaneProvisionerRequest({
        ...input,
        replayStore: createDataPlaneProvisionerReplayStore(replayEnv.PROVISIONER_REPLAY)
      })
    ));

    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok && result.code === "replay_detected"))
      .toHaveLength(19);
  });
});
