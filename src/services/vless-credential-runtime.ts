import {
  createCredentialDecryptor,
  type CredentialCryptoKey
} from "./credential-crypto";
import {
  resolveActiveCredentialByVlessUserId,
  type ActiveCredentialResolution,
  type CredentialLookupKey
} from "./active-credential-resolver";

const MAX_KEYRING_JSON_BYTES = 32 * 1024;
const MAX_KEYRING_ENTRIES = 8;
const MAX_LOOKUP_SECRET_CHARS = 256;

export interface VlessCredentialRuntimeBindings {
  DB?: D1Database;
  VIRAN_CREDENTIAL_ENCRYPTION_KEYRING?: string;
  VIRAN_CREDENTIAL_LOOKUP_KEYRING?: string;
}

export type RuntimeCredentialResolver = (
  userId: string,
  now: number
) => Promise<ActiveCredentialResolution>;

function decodeBase64Url(value: string): Uint8Array | null {
  if (typeof value !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(value) ||
      value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - value.length % 4) % 4);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function parseSerializedKeyring<T>(
  serialized: string,
  parseEntry: (record: Record<string, unknown>) => T | null
): readonly T[] | null {
  if (typeof serialized !== "string" ||
      serialized.length === 0 ||
      new TextEncoder().encode(serialized).byteLength > MAX_KEYRING_JSON_BYTES) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) ||
      parsed.length === 0 ||
      parsed.length > MAX_KEYRING_ENTRIES) return null;

  const entries: T[] = [];
  const versions = new Set<number>();
  let activeCount = 0;

  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const entry = parseEntry(record);
    if (!entry) return null;

    const version = record.version;
    const status = record.status;
    if (typeof version !== "number" ||
        !Number.isSafeInteger(version) ||
        version <= 0 ||
        (status !== "active" && status !== "verify_only") ||
        versions.has(version)) return null;

    if (status === "active") activeCount += 1;
    versions.add(version);
    entries.push(entry);
  }

  if (activeCount !== 1) return null;
  return Object.freeze(entries);
}

/**
 * Parses the AES-256-GCM keyring from a protected Worker secret.
 * The serialized input and returned key material must never be logged.
 */
export function parseCredentialEncryptionKeyringJson(
  serialized: string
): readonly CredentialCryptoKey[] | null {
  return parseSerializedKeyring(serialized, record => {
    if (Object.keys(record).length !== 3 ||
        !Object.hasOwn(record, "version") ||
        !Object.hasOwn(record, "secretBase64Url") ||
        !Object.hasOwn(record, "status") ||
        typeof record.secretBase64Url !== "string" ||
        (record.status !== "active" && record.status !== "verify_only")) {
      return null;
    }
    const raw = decodeBase64Url(record.secretBase64Url);
    if (!raw || raw.byteLength !== 32 ||
        encodeBase64Url(raw) !== record.secretBase64Url) return null;
    return Object.freeze({
      version: record.version as number,
      secretBase64Url: record.secretBase64Url,
      status: record.status
    });
  });
}

/**
 * Parses the independent HMAC-SHA-256 lookup keyring.
 * Lookup secrets are UTF-8 strings and must contain at least 32 characters.
 */
export function parseCredentialLookupKeyringJson(
  serialized: string
): readonly CredentialLookupKey[] | null {
  return parseSerializedKeyring(serialized, record => {
    if (Object.keys(record).length !== 3 ||
        !Object.hasOwn(record, "version") ||
        !Object.hasOwn(record, "secret") ||
        !Object.hasOwn(record, "status") ||
        typeof record.secret !== "string" ||
        record.secret.length < 32 ||
        record.secret.length > MAX_LOOKUP_SECRET_CHARS ||
        record.secret.trim() !== record.secret ||
        /[\u0000-\u001f\u007f]/.test(record.secret) ||
        (record.status !== "active" && record.status !== "verify_only")) {
      return null;
    }
    return Object.freeze({
      version: record.version as number,
      secret: record.secret,
      status: record.status
    });
  });
}

/**
 * Builds the VLESS credential resolver only when the D1 binding and both
 * independent, valid keyrings are present. Invalid configuration disables
 * the runtime path; there are no development-key or plaintext fallbacks.
 */
export function createVlessCredentialRuntimeResolver(
  bindings: VlessCredentialRuntimeBindings
): RuntimeCredentialResolver | null {
  if (!bindings.DB ||
      typeof bindings.VIRAN_CREDENTIAL_ENCRYPTION_KEYRING !== "string" ||
      typeof bindings.VIRAN_CREDENTIAL_LOOKUP_KEYRING !== "string") {
    return null;
  }

  const encryptionKeys = parseCredentialEncryptionKeyringJson(
    bindings.VIRAN_CREDENTIAL_ENCRYPTION_KEYRING
  );
  const lookupKeys = parseCredentialLookupKeyringJson(
    bindings.VIRAN_CREDENTIAL_LOOKUP_KEYRING
  );
  if (!encryptionKeys || !lookupKeys) return null;

  const resolverEnv = {
    DB: bindings.DB,
    lookupKeys,
    decryptCredential: createCredentialDecryptor(encryptionKeys)
  };

  return (userId, now) =>
    resolveActiveCredentialByVlessUserId(resolverEnv, userId, now);
}
