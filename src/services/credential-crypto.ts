const MAX_CREDENTIAL_PLAINTEXT_BYTES = 16 * 1024;
const ENVELOPE_PREFIX = "v1";

export interface CredentialCryptoKey {
  version: number;
  secretBase64Url: string;
  status: "active" | "verify_only";
}

export interface CredentialCryptoContext {
  credentialId: string;
  credentialVersion: number;
}

export interface EncryptedCredential {
  ciphertext: string;
  keyVersion: number;
}

function isValidContext(context: CredentialCryptoContext): boolean {
  return typeof context.credentialId === "string" &&
    context.credentialId.length > 0 &&
    context.credentialId.length <= 128 &&
    Number.isSafeInteger(context.credentialVersion) &&
    context.credentialVersion > 0;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - value.length % 4) % 4);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(value.byteLength);
  new Uint8Array(buffer).set(value);
  return buffer;
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < value.length; i += 1) {
    binary += String.fromCharCode(value[i]);
  }
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function validateKeyring(keys: readonly CredentialCryptoKey[]): boolean {
  const versions = new Set<number>();
  let activeCount = 0;
  for (const key of keys) {
    const raw = decodeBase64Url(key.secretBase64Url);
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        !raw || raw.byteLength !== 32 ||
        (key.status !== "active" && key.status !== "verify_only") ||
        versions.has(key.version)) return false;
    if (key.status === "active") activeCount += 1;
    versions.add(key.version);
  }
  return keys.length > 0 && activeCount === 1;
}

function associatedData(
  context: CredentialCryptoContext,
  keyVersion: number
): Uint8Array {
  return new TextEncoder().encode(
    `VIRAN-CREDENTIAL-ENVELOPE-v1:${context.credentialId}:${context.credentialVersion}:${keyVersion}`
  );
}

async function importAesKey(secretBase64Url: string): Promise<CryptoKey | null> {
  const raw = decodeBase64Url(secretBase64Url);
  if (!raw || raw.byteLength !== 32) return null;
  return crypto.subtle.importKey("raw", toArrayBuffer(raw), { name: "AES-GCM" }, false, [
    "encrypt", "decrypt"
  ]);
}

/**
 * Encrypts a credential envelope using AES-256-GCM.
 * Production key material must be a random 32-byte secret supplied outside D1.
 */
export async function encryptCredentialPayload(
  plaintext: string,
  context: CredentialCryptoContext,
  keys: readonly CredentialCryptoKey[]
): Promise<EncryptedCredential> {
  if (!isValidContext(context)) throw new Error("invalid_credential_crypto_context");
  if (new TextEncoder().encode(plaintext).byteLength > MAX_CREDENTIAL_PLAINTEXT_BYTES) {
    throw new Error("credential_plaintext_too_large");
  }
  if (!validateKeyring(keys)) throw new Error("credential_keyring_invalid");

  const activeKey = keys.find(key => key.status === "active");
  if (!activeKey) throw new Error("credential_active_key_unavailable");
  const imported = await importAesKey(activeKey.secretBase64Url);
  if (!imported) throw new Error("credential_active_key_invalid");

  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: toArrayBuffer(associatedData(context, activeKey.version)),
      tagLength: 128
    },
    imported,
    new TextEncoder().encode(plaintext)
  );

  return {
    keyVersion: activeKey.version,
    ciphertext: [
      ENVELOPE_PREFIX,
      encodeBase64Url(iv),
      encodeBase64Url(new Uint8Array(encrypted))
    ].join(".")
  };
}

/**
 * Returns null for unknown keys, malformed envelopes, context mismatch or
 * authentication failure. It never falls back to another key version.
 */
export async function decryptCredentialPayload(
  ciphertext: string,
  keyVersion: number,
  context: CredentialCryptoContext,
  keys: readonly CredentialCryptoKey[]
): Promise<string | null> {
  if (!isValidContext(context) ||
      !Number.isSafeInteger(keyVersion) || keyVersion <= 0 ||
      !validateKeyring(keys)) return null;

  const key = keys.find(item => item.version === keyVersion);
  if (!key) return null;
  const parts = ciphertext.split(".");
  if (parts.length !== 3 || parts[0] !== ENVELOPE_PREFIX) return null;

  const iv = decodeBase64Url(parts[1]);
  const encrypted = decodeBase64Url(parts[2]);
  if (!iv || iv.byteLength !== 12 || !encrypted || encrypted.byteLength < 16) {
    return null;
  }

  const imported = await importAesKey(key.secretBase64Url);
  if (!imported) return null;

  try {
    const decrypted = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(associatedData(context, keyVersion)),
        tagLength: 128
      },
      imported,
      toArrayBuffer(encrypted)
    );
    const plaintext = new TextDecoder("utf-8", { fatal: true }).decode(decrypted);
    if (new TextEncoder().encode(plaintext).byteLength > MAX_CREDENTIAL_PLAINTEXT_BYTES) {
      return null;
    }
    return plaintext;
  } catch {
    return null;
  }
}

export function createCredentialDecryptor(
  keys: readonly CredentialCryptoKey[]
): (
  ciphertext: string,
  keyVersion: number,
  context: CredentialCryptoContext
) => Promise<string | null> {
  return (ciphertext, keyVersion, context) =>
    decryptCredentialPayload(ciphertext, keyVersion, context, keys);
}
