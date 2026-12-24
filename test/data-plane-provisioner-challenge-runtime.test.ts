import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";
import { dataPlaneSigningKeyBindingName } from "../src/services/cloudflare-worker-data-plane-signing-key-api";
import {
  resolveDataPlaneProvisionerChallengeRuntime,
  type DataPlaneProvisionerChallengeRuntimeEnv
} from "../src/services/data-plane-provisioner-challenge-runtime";

type TestEnv = { PROVISIONER_REPLAY: DurableObjectNamespace<ProvisionerReplayDO> };
const testEnv = env as typeof env & TestEnv;

const PROVISIONER_ID = "viran_provisioner_0001";
const PROVISIONER_KEY_ID = "viran_provisioner_key_0001";
const WORKER_ID = "viran_worker_instance_0001";
const SOURCE_ID = "viran_source_instance_0001";
const WORKER_KEY_ID = "viran_worker_signing_key_0001";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function makeKeyPair(): Promise<{ privateKey: CryptoKey; publicRaw: Uint8Array }> {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privateKey = await crypto.subtle.importKey(
    "pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]
  );
  return { privateKey, publicRaw };
}

async function makeEnv(): Promise<DataPlaneProvisionerChallengeRuntimeEnv> {
  const pair = await makeKeyPair();
  const bindingName = await dataPlaneSigningKeyBindingName(WORKER_KEY_ID);
  return {
    VIRAN_DP_PROVISIONER_ID: PROVISIONER_ID,
    VIRAN_DP_PROVISIONER_KEY_ID: PROVISIONER_KEY_ID,
    VIRAN_DP_PROVISIONER_PUBLIC_KEY: toBase64Url(pair.publicRaw),
    VIRAN_DP_AUDIENCE_WORKER_ID: WORKER_ID,
    VIRAN_DP_SOURCE_INSTANCE_ID: SOURCE_ID,
    VIRAN_DP_WORKER_SIGNING_KEY_ID: WORKER_KEY_ID,
    VIRAN_DP_WORKER_SIGNING_KEY_VERSION: "1",
    PROVISIONER_REPLAY: testEnv.PROVISIONER_REPLAY,
    [bindingName]: pair.privateKey
  };
}

describe("Data Plane challenge runtime bindings", () => {
  it("resolves pinned identities, verify key bytes, secret_key CryptoKey, and durable replay namespace", async () => {
    const result = await resolveDataPlaneProvisionerChallengeRuntime(await makeEnv());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bindings.expectedProvisionerId).toBe(PROVISIONER_ID);
    expect(result.bindings.expectedAudienceWorkerId).toBe(WORKER_ID);
    expect(result.bindings.expectedSourceInstanceId).toBe(SOURCE_ID);
    expect(result.bindings.expectedWorkerSigningKeyId).toBe(WORKER_KEY_ID);
    expect(result.bindings.expectedWorkerSigningKeyVersion).toBe(1);
    expect(result.bindings.trustedProvisionerPublicKeyRaw.byteLength).toBe(32);
    expect(result.bindings.workerSigningKey.extractable).toBe(false);
    expect(result.bindings.workerSigningKey.usages).toEqual(["sign"]);
  });

  it("fails closed when any required trust configuration is missing", async () => {
    const input = await makeEnv();
    delete input.VIRAN_DP_PROVISIONER_ID;
    const result = await resolveDataPlaneProvisionerChallengeRuntime(input);
    expect(result).toEqual({ ok: false, code: "invalid_configuration" });
  });

  it("rejects non-canonical or wrong-length Provisioner public keys", async () => {
    const input = await makeEnv();
    input.VIRAN_DP_PROVISIONER_PUBLIC_KEY = "A".repeat(42);
    const result = await resolveDataPlaneProvisionerChallengeRuntime(input);
    expect(result).toEqual({ ok: false, code: "invalid_configuration" });
  });

  it("fails closed when the deterministic Worker secret_key binding is absent", async () => {
    const input = await makeEnv();
    const bindingName = await dataPlaneSigningKeyBindingName(WORKER_KEY_ID);
    delete input[bindingName];
    const result = await resolveDataPlaneProvisionerChallengeRuntime(input);
    expect(result).toEqual({ ok: false, code: "missing_signing_key" });
  });

  it("fails closed when the durable replay namespace is absent", async () => {
    const input = await makeEnv();
    delete input.PROVISIONER_REPLAY;
    const result = await resolveDataPlaneProvisionerChallengeRuntime(input);
    expect(result).toEqual({ ok: false, code: "missing_replay_store" });
  });

  it("rejects a key version that is not a canonical positive integer", async () => {
    const input = await makeEnv();
    input.VIRAN_DP_WORKER_SIGNING_KEY_VERSION = "01";
    const result = await resolveDataPlaneProvisionerChallengeRuntime(input);
    expect(result).toEqual({ ok: false, code: "invalid_configuration" });
  });
});
