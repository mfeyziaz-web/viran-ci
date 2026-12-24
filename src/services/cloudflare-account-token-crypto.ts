const ENVELOPE_PREFIX = "cf-token-v1";
const MAX_TOKEN_BYTES = 16 * 1024;

export interface CloudflareAccountTokenKey {
  version: number;
  secretBase64Url: string;
  status: "active" | "verify_only";
}

export interface EncryptedCloudflareAccountToken {
  ciphertext: string;
  keyVersion: number;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - value.length % 4) % 4);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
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
  for (let i = 0; i < value.length; i += 1) binary += String.fromCharCode(value[i]);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function validKeyring(keys: readonly CloudflareAccountTokenKey[]): boolean {
  const versions = new Set<number>();
  let active = 0;
  for (const key of keys) {
    if (!key || typeof key !== "object") return false;
    const raw = decodeBase64Url(key.secretBase64Url);
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        !raw || raw.byteLength !== 32 ||
        (key.status !== "active" && key.status !== "verify_only") ||
        versions.has(key.version)) return false;
    if (key.status === "active") active += 1;
    versions.add(key.version);
  }
  return keys.length > 0 && active === 1;
}

/**
 * Parses the serialized keyring supplied through a protected Worker secret.
 * The secret contains key material; callers must never log this input or result.
 */
export function parseCloudflareAccountTokenKeyringJson(
  serialized: string
): readonly CloudflareAccountTokenKey[] | null {
  if (typeof serialized !== "string" ||
      serialized.length === 0 ||
      serialized.length > 32 * 1024) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 8) return null;

  const keys: CloudflareAccountTokenKey[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (Object.keys(record).length !== 3 ||
        !Object.hasOwn(record, "version") ||
        !Object.hasOwn(record, "secretBase64Url") ||
        !Object.hasOwn(record, "status") ||
        typeof record.version !== "number" ||
        typeof record.secretBase64Url !== "string" ||
        (record.status !== "active" && record.status !== "verify_only")) return null;
    keys.push({
      version: record.version,
      secretBase64Url: record.secretBase64Url,
      status: record.status
    });
  }

  return validKeyring(keys) ? keys : null;
}

function validAccountId(accountId: string): boolean {
  return typeof accountId === "string" &&
    accountId.length > 0 &&
    accountId.length <= 128 &&
    !/[\u0000-\u0020\u007f]/.test(accountId);
}

function aad(accountId: string, keyVersion: number): Uint8Array {
  return new TextEncoder().encode(
    `VIRAN-CLOUDFLARE-ACCOUNT-TOKEN-v1:${accountId}:${keyVersion}`
  );
}

async function importKey(secretBase64Url: string): Promise<CryptoKey | null> {
  const raw = decodeBase64Url(secretBase64Url);
  if (!raw || raw.byteLength !== 32) return null;
  return crypto.subtle.importKey("raw", toArrayBuffer(raw), { name: "AES-GCM" }, false, [
    "encrypt", "decrypt"
  ]);
}

/**
 * Encrypts a Cloudflare API token for storage in cloudflare_accounts.
 * The account ID and key version are authenticated as AES-GCM additional data.
 */
export async function encryptCloudflareAccountToken(
  token: string,
  accountId: string,
  keys: readonly CloudflareAccountTokenKey[]
): Promise<EncryptedCloudflareAccountToken> {
  if (!validAccountId(accountId)) throw new Error("invalid_cloudflare_account_id");
  if (typeof token !== "string" || token.length === 0 || token.trim() !== token ||
      /[\u0000-\u001f\u007f]/.test(token) ||
      new TextEncoder().encode(token).byteLength > MAX_TOKEN_BYTES) {
    throw new Error("invalid_cloudflare_account_token");
  }
  if (!validKeyring(keys)) throw new Error("cloudflare_account_token_keyring_invalid");

  const activeKey = keys.find(key => key.status === "active");
  if (!activeKey) throw new Error("cloudflare_account_token_active_key_unavailable");
  const imported = await importKey(activeKey.secretBase64Url);
  if (!imported) throw new Error("cloudflare_account_token_active_key_invalid");

  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const encrypted = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: toArrayBuffer(aad(accountId, activeKey.version)),
    tagLength: 128
  }, imported, new TextEncoder().encode(token));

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
 * Decrypts only with the recorded key version and account-bound AAD.
 * Returns null for tampering, malformed data, unknown keys or wrong account.
 */
export async function decryptCloudflareAccountToken(
  ciphertext: string,
  keyVersion: number,
  accountId: string,
  keys: readonly CloudflareAccountTokenKey[]
): Promise<string | null> {
  if (!validAccountId(accountId) ||
      !Number.isSafeInteger(keyVersion) || keyVersion <= 0 ||
      !validKeyring(keys) ||
      typeof ciphertext !== "string" || ciphertext.length > MAX_TOKEN_BYTES * 2) {
    return null;
  }

  const key = keys.find(item => item.version === keyVersion);
  if (!key) return null;
  const parts = ciphertext.split(".");
  if (parts.length !== 3 || parts[0] !== ENVELOPE_PREFIX) return null;

  const iv = decodeBase64Url(parts[1]);
  const encrypted = decodeBase64Url(parts[2]);
  if (!iv || iv.byteLength !== 12 || !encrypted || encrypted.byteLength < 16) return null;

  const imported = await importKey(key.secretBase64Url);
  if (!imported) return null;

  try {
    const decrypted = await crypto.subtle.decrypt({
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad(accountId, keyVersion)),
      tagLength: 128
    }, imported, toArrayBuffer(encrypted));
    const token = new TextDecoder("utf-8", { fatal: true }).decode(decrypted);
    if (token.length === 0 || new TextEncoder().encode(token).byteLength > MAX_TOKEN_BYTES) {
      return null;
    }
    return token;
  } catch {
    return null;
  }
}
