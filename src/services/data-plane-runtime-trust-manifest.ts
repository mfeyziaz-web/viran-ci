import { dataPlaneSigningKeyBindingName } from "./cloudflare-worker-data-plane-signing-key-api";

const ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const VERSION_PATTERN = /^[1-9][0-9]{0,8}$/;

export interface DataPlaneRuntimeTrustManifestInput {
  provisionerId: string;
  provisionerKeyId: string;
  provisionerPublicKeyBase64Url: string;
  audienceWorkerId: string;
  sourceInstanceId: string;
  workerSigningKeyId: string;
  workerSigningKeyVersion: number;
}

export interface DataPlaneRuntimeTrustManifest {
  secretTextBindings: Array<{ name: string; text: string }>;
  secretKeyBindings: Array<{
    name: string;
    algorithm: "Ed25519";
    format: "pkcs8";
    usages: readonly ["sign"];
  }>;
  durableObjectBindings: Array<{
    name: "PROVISIONER_REPLAY";
    className: "ProvisionerReplayDO";
  }>;
}

export type DataPlaneRuntimeTrustManifestResult =
  | { ok: true; manifest: DataPlaneRuntimeTrustManifest }
  | {
      ok: false;
      code:
        | "invalid_identity"
        | "invalid_public_key"
        | "invalid_key_version"
        | "invalid_signing_key_id";
    };

function isId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isCanonicalEd25519PublicKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  try {
    const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=";
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const canonical = btoa(binary)
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/g, "");
    return bytes.byteLength === 32 && canonical === value;
  } catch {
    return false;
  }
}

/**
 * Builds the exact Worker-owned trust bindings required by the challenge
 * runtime. It performs no Cloudflare API calls and never accepts private keys.
 */
export async function buildDataPlaneRuntimeTrustManifest(
  input: DataPlaneRuntimeTrustManifestInput
): Promise<DataPlaneRuntimeTrustManifestResult> {
  if (!isId(input.provisionerId) ||
      !isId(input.provisionerKeyId) ||
      !isId(input.audienceWorkerId) ||
      !isId(input.sourceInstanceId) ||
      !isId(input.workerSigningKeyId)) {
    return { ok: false, code: "invalid_identity" };
  }

  if (!isCanonicalEd25519PublicKey(input.provisionerPublicKeyBase64Url)) {
    return { ok: false, code: "invalid_public_key" };
  }

  if (!Number.isSafeInteger(input.workerSigningKeyVersion) ||
      input.workerSigningKeyVersion < 1 ||
      !VERSION_PATTERN.test(String(input.workerSigningKeyVersion))) {
    return { ok: false, code: "invalid_key_version" };
  }

  let signingKeyBindingName: string;
  try {
    signingKeyBindingName = await dataPlaneSigningKeyBindingName(input.workerSigningKeyId);
  } catch {
    return { ok: false, code: "invalid_signing_key_id" };
  }

  return {
    ok: true,
    manifest: {
      secretTextBindings: [
        { name: "VIRAN_DP_PROVISIONER_ID", text: input.provisionerId },
        { name: "VIRAN_DP_PROVISIONER_KEY_ID", text: input.provisionerKeyId },
        {
          name: "VIRAN_DP_PROVISIONER_PUBLIC_KEY",
          text: input.provisionerPublicKeyBase64Url
        },
        { name: "VIRAN_DP_AUDIENCE_WORKER_ID", text: input.audienceWorkerId },
        { name: "VIRAN_DP_SOURCE_INSTANCE_ID", text: input.sourceInstanceId },
        { name: "VIRAN_DP_WORKER_SIGNING_KEY_ID", text: input.workerSigningKeyId },
        {
          name: "VIRAN_DP_WORKER_SIGNING_KEY_VERSION",
          text: String(input.workerSigningKeyVersion)
        }
      ],
      secretKeyBindings: [{
        name: signingKeyBindingName,
        algorithm: "Ed25519",
        format: "pkcs8",
        usages: ["sign"]
      }],
      durableObjectBindings: [{
        name: "PROVISIONER_REPLAY",
        className: "ProvisionerReplayDO"
      }]
    }
  };
}
