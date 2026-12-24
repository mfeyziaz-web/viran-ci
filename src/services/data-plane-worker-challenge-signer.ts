import { buildDataPlaneKeyChallengeMessage } from "./data-plane-source-lifecycle";

export type DataPlaneWorkerChallengePurpose = "enrollment" | "rotation";

export interface DataPlaneWorkerChallenge {
  purpose: DataPlaneWorkerChallengePurpose;
  sourceInstanceId: string;
  keyId: string;
  keyVersion: number;
  expiresAt: number;
  nonce: string;
}

export type DataPlaneWorkerChallengeSignatureResult =
  | { ok: true; signature: string }
  | {
      ok: false;
      code:
        | "invalid_challenge"
        | "invalid_signing_key"
        | "challenge_signing_failed";
    };

function isId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(value);
}

function decodeCanonicalNonce(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=";
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    const canonical = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    return bytes.byteLength === 32 && canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

function validChallenge(input: DataPlaneWorkerChallenge): boolean {
  return !!input &&
    (input.purpose === "enrollment" || input.purpose === "rotation") &&
    isId(input.sourceInstanceId) &&
    isId(input.keyId) &&
    Number.isSafeInteger(input.keyVersion) &&
    input.keyVersion >= 1 &&
    Number.isSafeInteger(input.expiresAt) &&
    input.expiresAt > 0 &&
    decodeCanonicalNonce(input.nonce) !== null;
}

function isSignOnlyEd25519Key(key: CryptoKey): boolean {
  return !!key &&
    key.type === "private" &&
    key.extractable === false &&
    key.algorithm?.name === "Ed25519" &&
    Array.isArray(key.usages) &&
    key.usages.length === 1 &&
    key.usages[0] === "sign";
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Signs only the fixed, versioned VIRAN challenge tuple with a non-extractable,
 * sign-only Ed25519 private CryptoKey supplied by a Worker secret_key binding.
 *
 * This is a pure runtime primitive, not an HTTP endpoint. The caller must add
 * its own authenticated request boundary before exposing it over the network.
 */
export async function signDataPlaneWorkerChallenge(
  key: CryptoKey,
  challenge: DataPlaneWorkerChallenge
): Promise<DataPlaneWorkerChallengeSignatureResult> {
  if (!validChallenge(challenge)) {
    return { ok: false, code: "invalid_challenge" };
  }
  if (!isSignOnlyEd25519Key(key)) {
    return { ok: false, code: "invalid_signing_key" };
  }

  try {
    const message = buildDataPlaneKeyChallengeMessage(challenge);
    const signature = await crypto.subtle.sign(
      { name: "Ed25519" },
      key,
      toOwnedArrayBuffer(message)
    );
    const bytes = new Uint8Array(signature);
    if (bytes.byteLength !== 64) {
      return { ok: false, code: "challenge_signing_failed" };
    }
    return { ok: true, signature: toBase64Url(bytes) };
  } catch {
    return { ok: false, code: "challenge_signing_failed" };
  }
}
