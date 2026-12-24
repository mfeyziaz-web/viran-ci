import {
  sha256HexBytes,
  verifyDataPlaneProvisionerRequest,
  type DataPlaneProvisionerRequest,
  type DataPlaneProvisionerReplayStore
} from "./data-plane-provisioner-request-auth";
import {
  signDataPlaneWorkerChallenge,
  type DataPlaneWorkerChallenge
} from "./data-plane-worker-challenge-signer";

const ROUTE_PATH = "/internal/data-plane/key-challenge";
const MAX_BODY_BYTES = 8 * 1024;
const MAX_CHALLENGE_TTL_MS = 10 * 60_000;

export interface DataPlaneProvisionerChallengeHandlerBindings {
  expectedProvisionerId: string;
  expectedAudienceWorkerId: string;
  expectedProvisionerKeyId: string;
  expectedSourceInstanceId: string;
  expectedWorkerSigningKeyId: string;
  expectedWorkerSigningKeyVersion: number;
  trustedProvisionerPublicKeyRaw: Uint8Array;
  workerSigningKey: CryptoKey;
  replayStore: DataPlaneProvisionerReplayStore;
  nowMs?: () => number;
}

function json(body: Record<string, string>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}

function isId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(value);
}

function decodeBase64Url(value: string, expectedLength: number): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - value.length % 4) % 4));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return bytes.byteLength === expectedLength && canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      total += result.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(result.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function parseChallenge(value: unknown): DataPlaneWorkerChallenge | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const expected = [
    "purpose", "sourceInstanceId", "keyId", "keyVersion", "expiresAt", "nonce"
  ];
  if (Object.keys(record).length !== expected.length ||
      !expected.every(key => Object.prototype.hasOwnProperty.call(record, key))) {
    return null;
  }
  if ((record.purpose !== "enrollment" && record.purpose !== "rotation") ||
      !isId(record.sourceInstanceId) || !isId(record.keyId) ||
      !Number.isSafeInteger(record.keyVersion) ||
      !Number.isSafeInteger(record.expiresAt) ||
      typeof record.nonce !== "string" ||
      !decodeBase64Url(record.nonce, 32)) {
    return null;
  }
  return {
    purpose: record.purpose,
    sourceInstanceId: record.sourceInstanceId,
    keyId: record.keyId,
    keyVersion: record.keyVersion as number,
    expiresAt: record.expiresAt as number,
    nonce: record.nonce
  };
}

function readAuthHeaders(request: Request): {
  keyId: string;
  timestampMs: number;
  nonce: string;
  signature: string;
  provisionerId: string;
  audienceWorkerId: string;
} | null {
  const provisionerId = request.headers.get("x-viran-provisioner-id");
  const audienceWorkerId = request.headers.get("x-viran-audience-worker-id");
  const keyId = request.headers.get("x-viran-key-id");
  const timestamp = request.headers.get("x-viran-timestamp-ms");
  const nonce = request.headers.get("x-viran-nonce");
  const signature = request.headers.get("x-viran-signature");
  if (!provisionerId || !audienceWorkerId || !keyId || !timestamp || !nonce || !signature ||
      !/^\d{1,16}$/.test(timestamp)) return null;
  const timestampMs = Number(timestamp);
  if (!Number.isSafeInteger(timestampMs) || timestampMs <= 0) return null;
  return { provisionerId, audienceWorkerId, keyId, timestampMs, nonce, signature };
}

/**
 * Authenticated, bounded challenge-signing handler. This is intentionally not
 * mounted on the Worker router by this change; deployment wiring is a separate
 * reviewed step after trusted key configuration and secret binding are defined.
 */
export async function handleDataPlaneProvisionerChallengeRequest(
  request: Request,
  bindings: DataPlaneProvisionerChallengeHandlerBindings
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== ROUTE_PATH) return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(contentType)) {
    return json({ error: "unsupported_media_type" }, 415);
  }

  if (!isId(bindings.expectedProvisionerId) ||
      !isId(bindings.expectedAudienceWorkerId) ||
      !isId(bindings.expectedProvisionerKeyId) ||
      !isId(bindings.expectedSourceInstanceId) ||
      !isId(bindings.expectedWorkerSigningKeyId) ||
      !Number.isSafeInteger(bindings.expectedWorkerSigningKeyVersion) ||
      bindings.expectedWorkerSigningKeyVersion < 1 ||
      !(bindings.trustedProvisionerPublicKeyRaw instanceof Uint8Array) ||
      bindings.trustedProvisionerPublicKeyRaw.byteLength !== 32) {
    return json({ error: "service_unavailable" }, 503);
  }

  const authHeaders = readAuthHeaders(request);
  if (!authHeaders ||
      authHeaders.provisionerId !== bindings.expectedProvisionerId ||
      authHeaders.audienceWorkerId !== bindings.expectedAudienceWorkerId ||
      authHeaders.keyId !== bindings.expectedProvisionerKeyId) {
    return json({ error: "unauthorized" }, 401);
  }

  const rawBody = await readBoundedBody(request);
  if (!rawBody) return json({ error: "payload_too_large_or_unreadable" }, 413);
  const bodySha256 = await sha256HexBytes(rawBody);
  const requestData: DataPlaneProvisionerRequest = {
    provisionerId: authHeaders.provisionerId,
    audienceWorkerId: authHeaders.audienceWorkerId,
    method: request.method,
    pathAndQuery: url.pathname + url.search,
    bodySha256
  };

  let trustedKey: CryptoKey;
  try {
    trustedKey = await crypto.subtle.importKey(
      "raw",
      bindings.trustedProvisionerPublicKeyRaw.slice().buffer as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
  } catch {
    return json({ error: "service_unavailable" }, 503);
  }

  const nowMs = (bindings.nowMs ?? Date.now)();
  const auth = await verifyDataPlaneProvisionerRequest({
    trustedKey,
    request: requestData,
    auth: {
      keyId: authHeaders.keyId,
      timestampMs: authHeaders.timestampMs,
      nonce: authHeaders.nonce,
      signature: authHeaders.signature
    },
    expectedProvisionerId: bindings.expectedProvisionerId,
    expectedAudienceWorkerId: bindings.expectedAudienceWorkerId,
    expectedKeyId: bindings.expectedProvisionerKeyId,
    nowMs,
    replayStore: bindings.replayStore
  });
  if (!auth.ok) {
    const status = auth.code === "replay_store_unavailable" ? 503 :
      auth.code === "replay_detected" ? 409 : 401;
    return json({ error: status === 503 ? "authentication_unavailable" :
      status === 409 ? "replay_detected" : "unauthorized" }, status);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    return json({ error: "invalid_challenge" }, 400);
  }
  const challenge = parseChallenge(parsed);
  if (!challenge ||
      challenge.sourceInstanceId !== bindings.expectedSourceInstanceId ||
      challenge.keyId !== bindings.expectedWorkerSigningKeyId ||
      challenge.keyVersion !== bindings.expectedWorkerSigningKeyVersion ||
      challenge.expiresAt <= nowMs ||
      challenge.expiresAt > nowMs + MAX_CHALLENGE_TTL_MS) {
    return json({ error: "invalid_challenge" }, 400);
  }

  const signed = await signDataPlaneWorkerChallenge(bindings.workerSigningKey, challenge);
  if (!signed.ok) {
    return json({ error: signed.code === "invalid_signing_key" ?
      "signing_unavailable" : "invalid_challenge" },
    signed.code === "invalid_signing_key" ? 503 : 400);
  }

  return new Response(JSON.stringify({ signature: signed.signature }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}
