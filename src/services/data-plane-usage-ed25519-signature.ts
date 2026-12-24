import { isValidEd25519PrimeOrderPublicKey } from "./ed25519-public-key-validation";

const USAGE_SIGNATURE_DOMAIN = new TextEncoder().encode("VIRAN-DP-USAGE-REPORT-V1" + String.fromCharCode(0));
const SIGNATURE_PREFIX = "ed25519=";
const encoder = new TextEncoder();

export interface DataPlaneUsageSignatureContext {
  sourceInstanceId: string;
  keyId: string;
  keyVersion: number;
  leaseId: string;
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function validContext(context: DataPlaneUsageSignatureContext): boolean {
  return [context.sourceInstanceId, context.keyId, context.leaseId].every(
    value => typeof value === "string" && value.length > 0 && value.length <= 128
  ) && Number.isSafeInteger(context.keyVersion) && context.keyVersion > 0;
}

function decodeCanonicalBase64Url(value: string, expectedLength: number): Uint8Array | null {
  // A canonical unpadded Base64URL encoding has a deterministic length.
  // Bound the input before regex, decoding, or allocating intermediate strings.
  if (value.length !== Math.ceil(expectedLength * 4 / 3) ||
      !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    let encoded = "";
    for (const byte of bytes) encoded += String.fromCharCode(byte);
    const canonical = btoa(encoded).split("+").join("-").split("/").join("_").replace(/=+$/g, "");
    return bytes.length === expectedLength && canonical === value ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Cheap syntax/length preflight for an HTTP signature header. Call before
 * resolving a Lease pin so malformed requests do not cause unnecessary D1
 * reads or elliptic-curve validation work.
 */
export function isCanonicalDataPlaneUsageSignatureHeader(value: unknown): value is string {
  return typeof value === "string" &&
    value.startsWith(SIGNATURE_PREFIX) &&
    decodeCanonicalBase64Url(value.slice(SIGNATURE_PREFIX.length), 64) !== null;
}

/**
 * Signed message format:
 * domain separator || uint32_be(metadata length) || UTF8(JSON tuple) ||
 * uint32_be(raw body length) || exact raw HTTP body bytes.
 * The tuple is [contractVersion, sourceInstanceId, keyId, keyVersion, leaseId].
 */
export function buildDataPlaneUsageSignatureMessage(
  rawBody: Uint8Array,
  context: DataPlaneUsageSignatureContext
): Uint8Array {
  if (!(rawBody instanceof Uint8Array) || rawBody.byteLength > 16 * 1024 ||
      !validContext(context)) {
    throw new Error("invalid_usage_signature_input");
  }
  const metadata = encoder.encode(JSON.stringify([
    1,
    context.sourceInstanceId,
    context.keyId,
    context.keyVersion,
    context.leaseId
  ]));
  const output = new Uint8Array(
    USAGE_SIGNATURE_DOMAIN.length + 4 + metadata.length + 4 + rawBody.length
  );
  let offset = 0;
  output.set(USAGE_SIGNATURE_DOMAIN, offset);
  offset += USAGE_SIGNATURE_DOMAIN.length;
  new DataView(output.buffer).setUint32(offset, metadata.length, false);
  offset += 4;
  output.set(metadata, offset);
  offset += metadata.length;
  new DataView(output.buffer).setUint32(offset, rawBody.length, false);
  offset += 4;
  output.set(rawBody, offset);
  return output;
}

/**
 * Verifies an Ed25519 signature over the exact raw request body and immutable
 * Lease/Source/key context. This primitive does not look up or authorize a key;
 * callers must obtain publicKeyRaw only from the Lease's immutable D1 pin.
 */
export async function verifyDataPlaneUsageEd25519Signature(input: {
  rawBody: Uint8Array;
  signatureHeader: string;
  publicKeyRaw: Uint8Array;
  context: DataPlaneUsageSignatureContext;
}): Promise<boolean> {
  if (!isCanonicalDataPlaneUsageSignatureHeader(input.signatureHeader)) {
    return false;
  }
  const signature = decodeCanonicalBase64Url(
    input.signatureHeader.slice(SIGNATURE_PREFIX.length), 64
  );
  if (!signature ||
      !(input.publicKeyRaw instanceof Uint8Array) ||
      !isValidEd25519PrimeOrderPublicKey(input.publicKeyRaw)) {
    return false;
  }

  let message: Uint8Array;
  try {
    message = buildDataPlaneUsageSignatureMessage(input.rawBody, input.context);
  } catch {
    return false;
  }

  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      asArrayBuffer(input.publicKeyRaw),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      asArrayBuffer(signature),
      asArrayBuffer(message)
    );
  } catch {
    return false;
  }
}
