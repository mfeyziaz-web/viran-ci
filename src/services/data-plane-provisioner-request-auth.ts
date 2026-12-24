const AUTH_DOMAIN = new TextEncoder().encode("VIRAN-DP-PROVISIONER-REQUEST-V1\0");
const AUTH_CONTRACT_VERSION = 1;
const encoder = new TextEncoder();
const DEFAULT_MAX_SKEW_MS = 30_000;
const MAX_ALLOWED_SKEW_MS = 120_000;

export interface DataPlaneProvisionerRequest {
  provisionerId: string;
  audienceWorkerId: string;
  method: string;
  pathAndQuery: string;
  bodySha256: string;
}

export interface DataPlaneProvisionerRequestAuth {
  keyId: string;
  timestampMs: number;
  nonce: string;
  signature: string;
}

export interface DataPlaneProvisionerReplayStore {
  /**
   * Atomically claims one nonce for one signing key until expiresAtMs.
   * Must return false if the key/nonce pair was already claimed.
   * Implementations must be durable across isolates and concurrent requests.
   */
  consume(input: {
    provisionerId: string;
    audienceWorkerId: string;
    keyId: string;
    nonce: string;
    expiresAtMs: number;
    nowMs: number;
  }): Promise<boolean>;
}

export type DataPlaneProvisionerAuthResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "invalid_request"
        | "invalid_authentication"
        | "invalid_trusted_key"
        | "request_expired"
        | "replay_detected"
        | "replay_store_unavailable";
    };

export type DataPlaneProvisionerSignResult =
  | { ok: true; auth: DataPlaneProvisionerRequestAuth }
  | { ok: false; code: "invalid_request" | "invalid_signing_key" | "request_signing_failed" };

function isId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(value);
}

function isCanonicalNonce(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=");
    if (binary.length !== 32) return false;
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "") === value;
  } catch {
    return false;
  }
}

function validRequest(input: DataPlaneProvisionerRequest): boolean {
  return !!input &&
    isId(input.provisionerId) &&
    isId(input.audienceWorkerId) &&
    typeof input.method === "string" &&
    /^[A-Z]{3,10}$/.test(input.method) &&
    typeof input.pathAndQuery === "string" &&
    input.pathAndQuery.length >= 1 &&
    input.pathAndQuery.length <= 2048 &&
    input.pathAndQuery.startsWith("/") &&
    !input.pathAndQuery.startsWith("//") &&
    !/[\\#\u0000-\u0020\u007f]/.test(input.pathAndQuery) &&
    typeof input.bodySha256 === "string" &&
    /^[a-f0-9]{64}$/.test(input.bodySha256);
}

function validAuth(input: DataPlaneProvisionerRequestAuth): boolean {
  return !!input &&
    isId(input.keyId) &&
    Number.isSafeInteger(input.timestampMs) &&
    input.timestampMs > 0 &&
    isCanonicalNonce(input.nonce) &&
    typeof input.signature === "string" &&
    /^[A-Za-z0-9_-]{86}$/.test(input.signature);
}

function isSignOnlyPrivateKey(key: CryptoKey): boolean {
  return !!key &&
    key.type === "private" &&
    key.extractable === false &&
    key.algorithm?.name === "Ed25519" &&
    Array.isArray(key.usages) &&
    key.usages.length === 1 &&
    key.usages[0] === "sign";
}

function isVerifyOnlyPublicKey(key: CryptoKey): boolean {
  return !!key &&
    key.type === "public" &&
    key.extractable === false &&
    key.algorithm?.name === "Ed25519" &&
    Array.isArray(key.usages) &&
    key.usages.length === 1 &&
    key.usages[0] === "verify";
}

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function fromBase64Url(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "==");
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return bytes.byteLength === 64 && canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Domain-separated canonical bytes. The exact method, path+query, body hash,
 * worker audience, Provisioner identity, key ID, timestamp and nonce are signed.
 * The raw request body must be hashed before JSON parsing or normalization.
 */
export function buildDataPlaneProvisionerRequestMessage(
  request: DataPlaneProvisionerRequest,
  auth: Pick<DataPlaneProvisionerRequestAuth, "keyId" | "timestampMs" | "nonce">
): Uint8Array {
  return new Uint8Array([
    ...AUTH_DOMAIN,
    ...encoder.encode(JSON.stringify([
      AUTH_CONTRACT_VERSION,
      request.provisionerId,
      request.audienceWorkerId,
      auth.keyId,
      request.method,
      request.pathAndQuery,
      auth.timestampMs,
      auth.nonce,
      request.bodySha256
    ]))
  ]);
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toOwnedArrayBuffer(bytes));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Creates an Ed25519 signature using a non-extractable, sign-only key. */
export async function signDataPlaneProvisionerRequest(
  key: CryptoKey,
  request: DataPlaneProvisionerRequest,
  auth: Omit<DataPlaneProvisionerRequestAuth, "signature">
): Promise<DataPlaneProvisionerSignResult> {
  if (!validRequest(request) || !isId(auth.keyId) ||
      !Number.isSafeInteger(auth.timestampMs) || auth.timestampMs <= 0 ||
      !isCanonicalNonce(auth.nonce)) {
    return { ok: false, code: "invalid_request" };
  }
  if (!isSignOnlyPrivateKey(key)) {
    return { ok: false, code: "invalid_signing_key" };
  }

  try {
    const message = buildDataPlaneProvisionerRequestMessage(request, auth);
    const signature = await crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      toOwnedArrayBuffer(message)
    );
    const bytes = new Uint8Array(signature);
    if (bytes.byteLength !== 64) {
      return { ok: false, code: "request_signing_failed" };
    }
    return { ok: true, auth: { ...auth, signature: toBase64Url(bytes) } };
  } catch {
    return { ok: false, code: "request_signing_failed" };
  }
}

/**
 * Verifies an authenticated Provisioner request at the target Worker.
 * trustedKey must be loaded from Worker-owned configuration, never from request data.
 * Replay protection is fail-closed and requires an atomic durable nonce store.
 */
export async function verifyDataPlaneProvisionerRequest(input: {
  trustedKey: CryptoKey;
  request: DataPlaneProvisionerRequest;
  auth: DataPlaneProvisionerRequestAuth;
  expectedProvisionerId: string;
  expectedAudienceWorkerId: string;
  expectedKeyId: string;
  nowMs: number;
  maxClockSkewMs?: number;
  replayStore: DataPlaneProvisionerReplayStore;
}): Promise<DataPlaneProvisionerAuthResult> {
  const skew = input.maxClockSkewMs ?? DEFAULT_MAX_SKEW_MS;
  if (!validRequest(input.request) || !validAuth(input.auth) ||
      !isId(input.expectedProvisionerId) || !isId(input.expectedAudienceWorkerId) ||
      !isId(input.expectedKeyId) ||
      !Number.isSafeInteger(input.nowMs) || input.nowMs <= 0 ||
      !Number.isSafeInteger(skew) || skew < 1_000 || skew > MAX_ALLOWED_SKEW_MS ||
      !Number.isSafeInteger(input.nowMs + 2 * skew) ||
      input.request.provisionerId !== input.expectedProvisionerId ||
      input.request.audienceWorkerId !== input.expectedAudienceWorkerId ||
      input.auth.keyId !== input.expectedKeyId) {
    return { ok: false, code: "invalid_request" };
  }
  if (!isVerifyOnlyPublicKey(input.trustedKey)) {
    return { ok: false, code: "invalid_trusted_key" };
  }
  if (input.auth.timestampMs < input.nowMs - skew ||
      input.auth.timestampMs > input.nowMs + skew) {
    return { ok: false, code: "request_expired" };
  }

  const signature = fromBase64Url(input.auth.signature);
  if (!signature) return { ok: false, code: "invalid_authentication" };

  try {
    const message = buildDataPlaneProvisionerRequestMessage(input.request, input.auth);
    const valid = await crypto.subtle.verify(
      { name: "Ed25519" },
      input.trustedKey,
      toOwnedArrayBuffer(signature),
      toOwnedArrayBuffer(message)
    );
    if (!valid) return { ok: false, code: "invalid_authentication" };
  } catch {
    return { ok: false, code: "invalid_authentication" };
  }

  try {
    const consumed = await input.replayStore.consume({
      provisionerId: input.request.provisionerId,
      audienceWorkerId: input.request.audienceWorkerId,
      keyId: input.auth.keyId,
      nonce: input.auth.nonce,
      // Retain from first receipt for the full maximum acceptance horizon.
      // An accepted timestamp may be up to `skew` ahead, then remain valid
      // for another `skew`; this yields a bounded maximum of 240 seconds.
      expiresAtMs: input.nowMs + 2 * skew,
      nowMs: input.nowMs
    });
    return consumed
      ? { ok: true }
      : { ok: false, code: "replay_detected" };
  } catch {
    return { ok: false, code: "replay_store_unavailable" };
  }
}
