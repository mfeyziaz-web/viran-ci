import type { ProvisionerReplayDO } from "../providers/worker-native/provisioner-replay-do";
import {
  dataPlaneSigningKeyBindingName
} from "./cloudflare-worker-data-plane-signing-key-api";
import {
  createDataPlaneProvisionerReplayStore
} from "./data-plane-provisioner-replay-store";
import type {
  DataPlaneProvisionerChallengeHandlerBindings
} from "./data-plane-provisioner-challenge-handler";

const ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/;

export interface DataPlaneProvisionerChallengeRuntimeEnv {
  VIRAN_DP_PROVISIONER_ID?: string;
  VIRAN_DP_PROVISIONER_KEY_ID?: string;
  VIRAN_DP_PROVISIONER_PUBLIC_KEY?: string;
  VIRAN_DP_AUDIENCE_WORKER_ID?: string;
  VIRAN_DP_SOURCE_INSTANCE_ID?: string;
  VIRAN_DP_WORKER_SIGNING_KEY_ID?: string;
  VIRAN_DP_WORKER_SIGNING_KEY_VERSION?: string;
  PROVISIONER_REPLAY?: DurableObjectNamespace<ProvisionerReplayDO>;
  [bindingName: string]: unknown;
}

export type DataPlaneProvisionerChallengeRuntimeResult =
  | { ok: true; bindings: DataPlaneProvisionerChallengeHandlerBindings }
  | {
      ok: false;
      code:
        | "invalid_configuration"
        | "missing_replay_store"
        | "missing_signing_key";
    };

function isId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function decodeCanonicalPublicKey(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=");
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const canonical = btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
    return bytes.byteLength === 32 && canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

function isSignOnlyEd25519PrivateKey(value: unknown): value is CryptoKey {
  if (!value || typeof value !== "object") return false;
  const key = value as CryptoKey;
  return key.type === "private" &&
    key.extractable === false &&
    key.algorithm?.name === "Ed25519" &&
    Array.isArray(key.usages) &&
    key.usages.length === 1 &&
    key.usages[0] === "sign";
}

/**
 * Resolves Worker-owned trust configuration without mounting an HTTP route.
 * The private signing key must arrive as a Cloudflare secret_key binding whose
 * deterministic name is derived from the immutable Worker signing key ID.
 */
export async function resolveDataPlaneProvisionerChallengeRuntime(
  env: DataPlaneProvisionerChallengeRuntimeEnv
): Promise<DataPlaneProvisionerChallengeRuntimeResult> {
  const provisionerId = env.VIRAN_DP_PROVISIONER_ID;
  const provisionerKeyId = env.VIRAN_DP_PROVISIONER_KEY_ID;
  const audienceWorkerId = env.VIRAN_DP_AUDIENCE_WORKER_ID;
  const sourceInstanceId = env.VIRAN_DP_SOURCE_INSTANCE_ID;
  const workerSigningKeyId = env.VIRAN_DP_WORKER_SIGNING_KEY_ID;
  const publicKeyRaw = decodeCanonicalPublicKey(env.VIRAN_DP_PROVISIONER_PUBLIC_KEY);
  const versionText = env.VIRAN_DP_WORKER_SIGNING_KEY_VERSION;

  if (!isId(provisionerId) ||
      !isId(provisionerKeyId) ||
      !isId(audienceWorkerId) ||
      !isId(sourceInstanceId) ||
      !isId(workerSigningKeyId) ||
      !publicKeyRaw ||
      typeof versionText !== "string" ||
      !VERSION_PATTERN.test(versionText)) {
    return { ok: false, code: "invalid_configuration" };
  }

  const keyVersion = Number(versionText);
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    return { ok: false, code: "invalid_configuration" };
  }

  const namespace = env.PROVISIONER_REPLAY;
  if (!namespace ||
      typeof namespace.idFromName !== "function" ||
      typeof namespace.get !== "function") {
    return { ok: false, code: "missing_replay_store" };
  }

  let bindingName: string;
  try {
    bindingName = await dataPlaneSigningKeyBindingName(workerSigningKeyId);
  } catch {
    return { ok: false, code: "invalid_configuration" };
  }

  const workerSigningKey = env[bindingName];
  if (!isSignOnlyEd25519PrivateKey(workerSigningKey)) {
    return { ok: false, code: "missing_signing_key" };
  }

  return {
    ok: true,
    bindings: {
      expectedProvisionerId: provisionerId,
      expectedAudienceWorkerId: audienceWorkerId,
      expectedProvisionerKeyId: provisionerKeyId,
      expectedSourceInstanceId: sourceInstanceId,
      expectedWorkerSigningKeyId: workerSigningKeyId,
      expectedWorkerSigningKeyVersion: keyVersion,
      trustedProvisionerPublicKeyRaw: publicKeyRaw,
      workerSigningKey,
      replayStore: createDataPlaneProvisionerReplayStore(namespace)
    }
  };
}
