import type { CloudflareApiFetch } from "./cloudflare-workers-api";

const API_BASE = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const WORKER_NAME_PATTERN = /^[a-z0-9_][a-z0-9_-]*$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const encoder = new TextEncoder();
const KEYPAIR_CHECK_DOMAIN = "VIRAN-DP-KEYPAIR-CHECK-V1\0";

export type CloudflareDataPlaneSigningKeyErrorCode =
  | "invalid_account_id"
  | "invalid_api_token"
  | "invalid_worker_name"
  | "invalid_key_id"
  | "invalid_ed25519_key_pair"
  | "worker_not_found"
  | "token_unauthorized"
  | "insufficient_permissions"
  | "rate_limited"
  | "secret_binding_conflict"
  | "secret_binding_rejected"
  | "secret_binding_outcome_unknown";

export type CloudflareDataPlaneSigningKeyResult =
  | {
      ok: true;
      value: {
        bindingName: string;
        algorithm: "Ed25519";
        format: "pkcs8";
        usages: readonly ["sign"];
      };
    }
  | { ok: false; code: CloudflareDataPlaneSigningKeyErrorCode };

export interface AddCloudflareDataPlaneSigningKeyInput {
  cloudflareAccountId: string;
  apiToken: string;
  workerName: string;
  keyId: string;
  privateKeyPkcs8: Uint8Array;
  publicKeyRaw: Uint8Array;
}

/**
 * Produces a deterministic, opaque Worker binding name for one immutable key ID.
 * The key ID itself is never embedded in the binding name or sent to Cloudflare.
 */
export async function dataPlaneSigningKeyBindingName(keyId: string): Promise<string> {
  if (typeof keyId !== "string" || !KEY_ID_PATTERN.test(keyId)) {
    throw new Error("invalid_key_id");
  }
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(keyId));
  const suffix = Array.from(new Uint8Array(digest).slice(0, 16), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("").toUpperCase();
  return "VIRAN_DP_SK_" + suffix;
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function validInput(input: AddCloudflareDataPlaneSigningKeyInput): boolean {
  return typeof input.cloudflareAccountId === "string" &&
    ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId) &&
    typeof input.apiToken === "string" &&
    input.apiToken.length > 0 &&
    input.apiToken.trim() === input.apiToken &&
    !/[\u0000-\u0020\u007f]/.test(input.apiToken) &&
    typeof input.workerName === "string" &&
    input.workerName.length > 0 &&
    input.workerName.length <= 63 &&
    WORKER_NAME_PATTERN.test(input.workerName) &&
    typeof input.keyId === "string" &&
    KEY_ID_PATTERN.test(input.keyId) &&
    input.privateKeyPkcs8 instanceof Uint8Array &&
    input.privateKeyPkcs8.byteLength >= 32 &&
    input.privateKeyPkcs8.byteLength <= 256 &&
    input.publicKeyRaw instanceof Uint8Array &&
    input.publicKeyRaw.byteLength === 32;
}

async function keyPairMatches(input: AddCloudflareDataPlaneSigningKeyInput): Promise<boolean> {
  try {
    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      asArrayBuffer(input.privateKeyPkcs8),
      { name: "Ed25519" },
      false,
      ["sign"]
    );
    const publicKey = await crypto.subtle.importKey(
      "raw",
      asArrayBuffer(input.publicKeyRaw),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const challenge = encoder.encode(KEYPAIR_CHECK_DOMAIN + input.keyId);
    const signature = await crypto.subtle.sign(
      { name: "Ed25519" },
      privateKey,
      asArrayBuffer(challenge)
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      signature,
      asArrayBuffer(challenge)
    );
  } catch {
    return false;
  }
}

function parseSuccessEnvelope(value: unknown, bindingName: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const envelope = value as Record<string, unknown>;
  if (envelope.success !== true ||
      !envelope.result ||
      typeof envelope.result !== "object" ||
      Array.isArray(envelope.result)) return false;
  const result = envelope.result as Record<string, unknown>;
  if (result.name !== bindingName || result.type !== "secret_key" ||
      result.format !== "pkcs8" ||
      !result.algorithm || typeof result.algorithm !== "object" ||
      Array.isArray(result.algorithm) ||
      (result.algorithm as Record<string, unknown>).name !== "Ed25519" ||
      !Array.isArray(result.usages) ||
      result.usages.length !== 1 ||
      result.usages[0] !== "sign") return false;
  return true;
}

/**
 * Adds one immutable Ed25519 private-key binding to a Worker.
 *
 * The Cloudflare API marks key_base64 as write-only sensitive input. The
 * provider response is reduced to safe metadata and is never returned raw.
 * This function makes exactly one PUT request: it never overwrites by retry,
 * performs no automatic reconciliation, and never logs key material.
 *
 * A successful API response proves only that the binding was accepted. The
 * caller must still obtain a signature from the target Worker and verify it
 * against the registered public key before activating the Source in D1.
 */
export async function addCloudflareDataPlaneSigningKey(
  input: AddCloudflareDataPlaneSigningKeyInput,
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareDataPlaneSigningKeyResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_account_id" };
  }
  if (!validInput(input)) {
    if (typeof input.cloudflareAccountId !== "string" ||
        !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) {
      return { ok: false, code: "invalid_account_id" };
    }
    if (typeof input.apiToken !== "string" ||
        input.apiToken.length === 0 ||
        input.apiToken.trim() !== input.apiToken ||
        /[\u0000-\u0020\u007f]/.test(input.apiToken)) {
      return { ok: false, code: "invalid_api_token" };
    }
    if (typeof input.workerName !== "string" ||
        input.workerName.length === 0 ||
        input.workerName.length > 63 ||
        !WORKER_NAME_PATTERN.test(input.workerName)) {
      return { ok: false, code: "invalid_worker_name" };
    }
    if (typeof input.keyId !== "string" || !KEY_ID_PATTERN.test(input.keyId)) {
      return { ok: false, code: "invalid_key_id" };
    }
    return { ok: false, code: "invalid_ed25519_key_pair" };
  }

  if (!await keyPairMatches(input)) {
    return { ok: false, code: "invalid_ed25519_key_pair" };
  }

  const bindingName = await dataPlaneSigningKeyBindingName(input.keyId);
  const privateKeyCopy = input.privateKeyPkcs8.slice();
  let body: string;
  try {
    body = JSON.stringify({
      name: bindingName,
      type: "secret_key",
      format: "pkcs8",
      key_base64: encodeBase64(privateKeyCopy),
      algorithm: { name: "Ed25519" },
      usages: ["sign"]
    });
  } finally {
    privateKeyCopy.fill(0);
  }

  let response: Response;
  try {
    response = await fetcher(
      API_BASE + "/accounts/" + input.cloudflareAccountId +
        "/workers/scripts/" + encodeURIComponent(input.workerName) + "/secrets",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + input.apiToken,
          accept: "application/json",
          "content-type": "application/json"
        },
        body,
        redirect: "error"
      }
    );
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  } finally {
    body = "";
  }

  if (response.status === 401) return { ok: false, code: "token_unauthorized" };
  if (response.status === 403) return { ok: false, code: "insufficient_permissions" };
  if (response.status === 404) return { ok: false, code: "worker_not_found" };
  if (response.status === 409) return { ok: false, code: "secret_binding_conflict" };
  if (response.status === 429) return { ok: false, code: "rate_limited" };
  if (response.status >= 400 && response.status < 500) {
    return { ok: false, code: "secret_binding_rejected" };
  }
  if (!response.ok) return { ok: false, code: "secret_binding_outcome_unknown" };

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }
  if (!parseSuccessEnvelope(payload, bindingName)) {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  return {
    ok: true,
    value: {
      bindingName,
      algorithm: "Ed25519",
      format: "pkcs8",
      usages: ["sign"]
    }
  };
}
