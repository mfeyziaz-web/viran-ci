const MAX_KEYRING_JSON_BYTES = 32 * 1024;
const MAX_KEYRING_ENTRIES = 8;
const MAX_CONFIG_BYTES = 16 * 1024;
const MAX_ID_CHARS = 128;
const DOMAIN = "VIRAN\\0COMMERCE_CREDENTIAL_INTENT\\0v1\\0";

export interface CommerceCredentialIntentKey {
  version: number;
  secretBase64Url: string;
  status: "active" | "verify_only";
}

export interface CommerceCredentialIntentIdentity {
  intentId: string;
  jobId: string;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  endpointRevision: string;
}

export interface CommerceCredentialIntentPayload {
  credentialUserId: string;
  configText: string;
}

export interface EncryptedCommerceCredentialIntent {
  ciphertext: string;
  keyVersion: number;
}

function decodeBase64Url(value: string): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) ||
      value.length % 4 === 1) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - value.length % 4) % 4);
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    if (encodeBase64Url(bytes) !== value) return null;
    return bytes;
  } catch {
    return null;
  }
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(value.byteLength);
  new Uint8Array(buffer).set(value);
  return buffer;
}

function validIdentity(identity: CommerceCredentialIntentIdentity): boolean {
  return [identity.intentId, identity.jobId, identity.subscriptionId,
    identity.assignmentId, identity.workerId, identity.endpointRevision].every(
      value => typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS
    );
}

function validPayload(payload: CommerceCredentialIntentPayload): boolean {
  return typeof payload.credentialUserId === "string" &&
    /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(payload.credentialUserId) &&
    typeof payload.configText === "string" &&
    new TextEncoder().encode(payload.configText).byteLength > 0 &&
    new TextEncoder().encode(payload.configText).byteLength <= MAX_CONFIG_BYTES;
}

function associatedData(identity: CommerceCredentialIntentIdentity, keyVersion: number): Uint8Array {
  return new TextEncoder().encode(DOMAIN + JSON.stringify({
    schemaVersion: 1,
    intentId: identity.intentId,
    jobId: identity.jobId,
    subscriptionId: identity.subscriptionId,
    assignmentId: identity.assignmentId,
    workerId: identity.workerId,
    endpointRevision: identity.endpointRevision,
    keyVersion
  }));
}

function validKeyring(keys: readonly CommerceCredentialIntentKey[]): boolean {
  if (keys.length === 0 || keys.length > MAX_KEYRING_ENTRIES) return false;
  const versions = new Set<number>();
  let activeCount = 0;
  for (const key of keys) {
    const raw = decodeBase64Url(key.secretBase64Url);
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        (key.status !== "active" && key.status !== "verify_only") ||
        !raw || raw.byteLength !== 32 || versions.has(key.version)) return false;
    if (key.status === "active") activeCount += 1;
    versions.add(key.version);
  }
  return activeCount === 1;
}

async function importKey(secretBase64Url: string): Promise<CryptoKey | null> {
  const raw = decodeBase64Url(secretBase64Url);
  if (!raw || raw.byteLength !== 32) return null;
  return crypto.subtle.importKey("raw", toArrayBuffer(raw), { name: "AES-GCM" }, false, [
    "encrypt", "decrypt"
  ]);
}

/** Strictly parses a separately scoped AES-256-GCM keyring. Never log the input. */
export function parseCommerceCredentialIntentKeyring(
  serialized: string
): readonly CommerceCredentialIntentKey[] | null {
  if (typeof serialized !== "string" || serialized.length === 0 ||
      new TextEncoder().encode(serialized).byteLength > MAX_KEYRING_JSON_BYTES) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(serialized) as unknown; } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length === 0 ||
      parsed.length > MAX_KEYRING_ENTRIES) return null;

  const versions = new Set<number>();
  const keys: CommerceCredentialIntentKey[] = [];
  let activeCount = 0;
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (Object.keys(record).sort().join(",") !== "secretBase64Url,status,version" ||
        typeof record.version !== "number" || !Number.isSafeInteger(record.version) ||
        record.version <= 0 ||
        (record.status !== "active" && record.status !== "verify_only") ||
        typeof record.secretBase64Url !== "string" ||
        !decodeBase64Url(record.secretBase64Url) ||
        decodeBase64Url(record.secretBase64Url)?.byteLength !== 32 ||
        versions.has(record.version)) return null;
    if (record.status === "active") activeCount += 1;
    versions.add(record.version);
    keys.push(Object.freeze({
      version: record.version,
      secretBase64Url: record.secretBase64Url,
      status: record.status
    }));
  }
  return activeCount === 1 ? Object.freeze(keys) : null;
}

export async function encryptCommerceCredentialIntent(
  identity: CommerceCredentialIntentIdentity,
  payload: CommerceCredentialIntentPayload,
  keys: readonly CommerceCredentialIntentKey[]
): Promise<EncryptedCommerceCredentialIntent> {
  if (!validIdentity(identity) || !validPayload(payload)) {
    throw new Error("commerce_credential_intent_invalid_input");
  }
  const active = keys.find(key => key.status === "active");
  if (!active || !validKeyring(keys)) {
    throw new Error("commerce_credential_intent_keyring_invalid");
  }
  const key = await importKey(active.secretBase64Url);
  if (!key) throw new Error("commerce_credential_intent_key_invalid");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify({
    schemaVersion: 1,
    credentialUserId: payload.credentialUserId.toLowerCase(),
    configText: payload.configText
  }));
  const encrypted = await crypto.subtle.encrypt({
    name: "AES-GCM",
    iv,
    additionalData: toArrayBuffer(associatedData(identity, active.version)),
    tagLength: 128
  }, key, plaintext);
  return {
    keyVersion: active.version,
    ciphertext: ["v1", encodeBase64Url(iv), encodeBase64Url(new Uint8Array(encrypted))].join(".")
  };
}

/** Decrypts only with the declared key version and exact immutable identity. */
export async function decryptCommerceCredentialIntent(
  identity: CommerceCredentialIntentIdentity,
  encrypted: EncryptedCommerceCredentialIntent,
  keys: readonly CommerceCredentialIntentKey[]
): Promise<CommerceCredentialIntentPayload | null> {
  if (!encrypted || typeof encrypted.ciphertext !== "string" ||
      !validIdentity(identity) || !validKeyring(keys) ||
      !Number.isSafeInteger(encrypted.keyVersion) || encrypted.keyVersion <= 0) return null;
  const keyEntry = keys.find(key => key.version === encrypted.keyVersion);
  if (!keyEntry) return null;
  const parts = encrypted.ciphertext.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const iv = decodeBase64Url(parts[1]);
  const ciphertext = decodeBase64Url(parts[2]);
  if (!iv || iv.byteLength !== 12 || !ciphertext || ciphertext.byteLength < 16) return null;
  const key = await importKey(keyEntry.secretBase64Url);
  if (!key) return null;
  try {
    const plaintext = await crypto.subtle.decrypt({
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(associatedData(identity, encrypted.keyVersion)),
      tagLength: 128
    }, key, toArrayBuffer(ciphertext));
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).sort().join(",") !== "configText,credentialUserId,schemaVersion" ||
        record.schemaVersion !== 1 ||
        typeof record.credentialUserId !== "string" ||
        typeof record.configText !== "string") return null;
    const payload = {
      credentialUserId: record.credentialUserId,
      configText: record.configText
    };
    return validPayload(payload) ? payload : null;
  } catch {
    return null;
  }
}
