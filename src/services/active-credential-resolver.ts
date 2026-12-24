import { vlessUserIdMatches } from "../providers/worker-native/vless";
import { isVlessConfigBoundToServiceUrl } from "./vless-config-validation";

const LOOKUP_DOMAIN = "VIRAN\\0CREDENTIAL_LOOKUP\\0v1\\0";
const MAX_CONFIG_BYTES = 16 * 1024;

export interface CredentialLookupKey {
  version: number;
  secret: string;
  status: "active" | "verify_only";
}

export interface ActiveCredentialResolverEnv {
  DB: D1Database;
  lookupKeys: readonly CredentialLookupKey[];
  decryptCredential(
    ciphertext: string,
    keyVersion: number,
    context: { credentialId: string; credentialVersion: number }
  ): Promise<string | null>;
}

export interface ActiveCredentialLocator {
  subscriptionId?: string;
  customerUserId?: string;
  vlessUserId?: string;
  now: number;
}

export type ActiveCredentialResolution =
  | {
      status: "active";
      credentialId: string;
      subscriptionId: string;
      customerUserId: string;
      credentialVersion: number;
      credentialType: string;
      vlessUserId: string;
      configText: string;
      assignmentId: string;
      workerId: string;
      serviceUrl: string;
      expiresAt: number | null;
    }
  | {
      status: "rejected";
      code:
        | "invalid_locator"
        | "invalid_timestamp"
        | "credential_not_found_or_inactive"
        | "credential_lookup_key_unavailable"
        | "credential_decryption_failed"
        | "credential_payload_invalid";
    };

interface CredentialRow {
  id: string;
  subscription_id: string;
  customer_user_id: string;
  credential_type: string;
  credential_ciphertext: string;
  credential_key_version: number;
  credential_version: number;
  expires_at: number | null;
  assignment_id: string;
  worker_id: string;
  service_url: string;
  vless_endpoint_metadata_json: string | null;
}

interface LookupHashRow {
  key_version: number;
  lookup_hash: string;
}

interface CredentialEnvelope {
  schemaVersion: 1;
  credentialUserId: string;
  configText: string;
}

function normalizeUuid(value: string): string | null {
  const compact = /^[a-fA-F0-9]{32}$/.test(value);
  const dashed =
    /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(value);
  if (!compact && !dashed) return null;
  return value.replace(/-/g, "").toLowerCase();
}

function parseCredentialEnvelope(value: string): CredentialEnvelope | null {
  if (new TextEncoder().encode(value).byteLength > MAX_CONFIG_BYTES) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).length !== 3 ||
      record.schemaVersion !== 1 ||
      typeof record.credentialUserId !== "string" ||
      typeof record.configText !== "string" ||
      record.configText.length === 0) return null;

  if (!normalizeUuid(record.credentialUserId)) return null;
  return {
    schemaVersion: 1,
    credentialUserId: record.credentialUserId,
    configText: record.configText
  };
}

function validLookupKeys(keys: readonly CredentialLookupKey[]): boolean {
  const versions = new Set<number>();
  let activeKeys = 0;
  for (const key of keys) {
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        typeof key.secret !== "string" || key.secret.length < 32 ||
        (key.status !== "active" && key.status !== "verify_only") ||
        versions.has(key.version)) return false;
    if (key.status === "active") activeKeys += 1;
    versions.add(key.version);
  }
  return keys.length > 0 && activeKeys === 1;
}

export async function computeCredentialLookupHash(userId: string, secret: string): Promise<string> {
  const normalized = normalizeUuid(userId);
  if (!normalized) throw new Error("invalid_vless_credential_uuid");

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(LOOKUP_DOMAIN + normalized)
  );
  return Array.from(new Uint8Array(signature), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function findCredentialIdByVlessUserId(
  env: ActiveCredentialResolverEnv,
  userId: string
): Promise<{ credentialId: string; matchedKeyVersion: number } | null> {
  const lookups = await Promise.all(env.lookupKeys.map(async key => ({
    keyVersion: key.version,
    lookupHash: await computeCredentialLookupHash(userId, key.secret)
  })));

  const clauses = lookups.map(() => "(key_version = ? AND lookup_hash = ?)").join(" OR ");
  const values = lookups.flatMap(item => [item.keyVersion, item.lookupHash]);
  const result = await env.DB.prepare(`
    SELECT credential_id, key_version
      FROM subscription_credential_lookup_hashes
     WHERE ${clauses}
     LIMIT 3
  `).bind(...values).all<{ credential_id: string; key_version: number }>();

  const rows = result.results ?? [];
  const credentialIds = [...new Set(rows.map(row => row.credential_id))];
  if (credentialIds.length !== 1) return null;

  const matched = rows.find(row => row.credential_id === credentialIds[0]);
  if (!matched) return null;
  return {
    credentialId: matched.credential_id,
    matchedKeyVersion: matched.key_version
  };
}

async function loadActiveCredential(
  env: ActiveCredentialResolverEnv,
  locator: ActiveCredentialLocator,
  credentialId?: string
): Promise<ActiveCredentialResolution> {
  const row = await env.DB.prepare(`
    SELECT c.id, c.subscription_id, s.customer_user_id,
           c.credential_type, c.credential_ciphertext,
           c.credential_key_version, c.credential_version,
           s.expires_at, a.id AS assignment_id, w.id AS worker_id,
           w.service_url, w.vless_endpoint_metadata_json
      FROM subscription_credentials c
      JOIN subscriptions s ON s.id = c.subscription_id
      JOIN users u ON u.id = s.customer_user_id
      JOIN worker_assignments a
        ON a.id = c.assignment_id
       AND a.subscription_id = s.id
       AND a.worker_id = c.worker_id
      JOIN workers w ON w.id = c.worker_id AND w.account_id = a.account_id
      JOIN cloudflare_accounts ca ON ca.id = w.account_id
     WHERE c.status = 'active'
       AND c.credential_ciphertext IS NOT NULL
       AND c.credential_key_version IS NOT NULL
       AND c.assignment_id IS NOT NULL
       AND c.worker_id IS NOT NULL
       AND s.status = 'active'
       AND (s.starts_at IS NULL OR s.starts_at <= ?)
       AND (s.expires_at IS NULL OR s.expires_at > ?)
       AND u.status = 'active'
       AND a.status = 'active'
       AND w.status = 'active'
       AND ca.status = 'active'
       AND w.service_url IS NOT NULL
       AND length(w.service_url) > 0
       AND w.vless_endpoint_metadata_json IS NOT NULL
       AND length(w.vless_endpoint_metadata_json) > 0
       AND (? IS NULL OR s.id = ?)
       AND (? IS NULL OR s.customer_user_id = ?)
       AND (? IS NULL OR c.id = ?)
     LIMIT 2
  `).bind(
    locator.now, locator.now,
    locator.subscriptionId ?? null, locator.subscriptionId ?? null,
    locator.customerUserId ?? null, locator.customerUserId ?? null,
    credentialId ?? null, credentialId ?? null
  ).all<CredentialRow>();

  const rows = row.results ?? [];
  if (rows.length !== 1) {
    return { status: "rejected", code: "credential_not_found_or_inactive" };
  }
  const credential = rows[0];

  let plaintext: string | null;
  try {
    plaintext = await env.decryptCredential(
      credential.credential_ciphertext,
      credential.credential_key_version,
      {
        credentialId: credential.id,
        credentialVersion: credential.credential_version
      }
    );
  } catch {
    plaintext = null;
  }
  if (plaintext === null) {
    return { status: "rejected", code: "credential_decryption_failed" };
  }

  const envelope = parseCredentialEnvelope(plaintext);
  if (!envelope) {
    return { status: "rejected", code: "credential_payload_invalid" };
  }

  if (!isVlessConfigBoundToServiceUrl(
    envelope.configText,
    envelope.credentialUserId,
    credential.service_url,
    credential.vless_endpoint_metadata_json
  )) {
    return { status: "rejected", code: "credential_payload_invalid" };
  }

  const lookupRows = await env.DB.prepare(`
    SELECT key_version, lookup_hash
      FROM subscription_credential_lookup_hashes
     WHERE credential_id = ?
  `).bind(credential.id).all<LookupHashRow>();
  const storedHashes = lookupRows.results ?? [];

  let lookupVerified = false;
  for (const key of env.lookupKeys) {
    const stored = storedHashes.find(item => item.key_version === key.version);
    if (!stored) continue;
    const calculated = await computeCredentialLookupHash(envelope.credentialUserId, key.secret);
    if (calculated === stored.lookup_hash) {
      lookupVerified = true;
      break;
    }
  }

  if (!lookupVerified ||
      (locator.vlessUserId !== undefined &&
       !vlessUserIdMatches(envelope.credentialUserId, locator.vlessUserId))) {
    return { status: "rejected", code: "credential_payload_invalid" };
  }

  return {
    status: "active",
    credentialId: credential.id,
    subscriptionId: credential.subscription_id,
    customerUserId: credential.customer_user_id,
    credentialVersion: credential.credential_version,
    credentialType: credential.credential_type,
    vlessUserId: envelope.credentialUserId,
    configText: envelope.configText,
    assignmentId: credential.assignment_id,
    workerId: credential.worker_id,
    serviceUrl: credential.service_url,
    expiresAt: credential.expires_at
  };
}

/**
 * Resolves an inbound VLESS UUID to an active, owned credential.
 * Only keyed lookup digests are queried; the raw UUID is never persisted.
 */
export async function resolveActiveCredentialByVlessUserId(
  env: ActiveCredentialResolverEnv,
  userId: string,
  now: number
): Promise<ActiveCredentialResolution> {
  if (!Number.isSafeInteger(now) || now <= 0) {
    return { status: "rejected", code: "invalid_timestamp" };
  }
  if (!normalizeUuid(userId) || !validLookupKeys(env.lookupKeys)) {
    return { status: "rejected", code: "credential_lookup_key_unavailable" };
  }

  const match = await findCredentialIdByVlessUserId(env, userId);
  if (!match) {
    return { status: "rejected", code: "credential_not_found_or_inactive" };
  }

  return loadActiveCredential(env, { now, vlessUserId: userId }, match.credentialId);
}

/**
 * Resolves the exact stored customer config for Telegram resend.
 * Ownership is enforced in SQL and subscription/credential state is rechecked.
 */
export async function resolveActiveCredentialForCustomerSubscription(
  env: ActiveCredentialResolverEnv,
  input: { subscriptionId: string; customerUserId: string; now: number }
): Promise<ActiveCredentialResolution> {
  if (!input.subscriptionId || !input.customerUserId) {
    return { status: "rejected", code: "invalid_locator" };
  }
  if (!Number.isSafeInteger(input.now) || input.now <= 0) {
    return { status: "rejected", code: "invalid_timestamp" };
  }
  if (!validLookupKeys(env.lookupKeys)) {
    return { status: "rejected", code: "credential_lookup_key_unavailable" };
  }

  return loadActiveCredential(env, {
    subscriptionId: input.subscriptionId,
    customerUserId: input.customerUserId,
    now: input.now
  });
}
