import {
  computeCredentialLookupHash,
  type CredentialLookupKey
} from "./active-credential-resolver";
import {
  encryptCredentialPayload,
  type CredentialCryptoKey
} from "./credential-crypto";
import { isVlessConfigBoundToServiceUrl } from "./vless-config-validation";

const ISSUANCE_FINGERPRINT_DOMAIN = "VIRAN\\0CREDENTIAL_ISSUANCE\\0v1\\0";
const MAX_CONFIG_BYTES = 16 * 1024;

export interface CredentialIssuanceEnv {
  DB: D1Database;
  lookupKeys: readonly CredentialLookupKey[];
  encryptionKeys: readonly CredentialCryptoKey[];
}

export interface IssueVlessCredentialInput {
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  vlessUserId: string;
  configText: string;
  idempotencyKey: string;
  requestedAt: number;
}

export interface CommerceJobCredentialIssuanceInput extends IssueVlessCredentialInput {
  jobId: string;
  lockToken: string;
}

export type CredentialIssuanceResult =
  | {
      status: "issued" | "already_issued" | "already_active";
      credentialId: string;
      subscriptionId: string;
      assignmentId: string;
      workerId: string;
      credentialVersion: number;
      rotatedFromCredentialId: string | null;
    }
  | {
      status: "rejected";
      code:
        | "invalid_input"
        | "invalid_vless_config"
        | "lookup_key_unavailable"
        | "encryption_key_unavailable"
        | "subscription_or_assignment_inactive"
        | "active_credential_conflict"
        | "idempotency_conflict"
        | "idempotency_replay_inactive"
        | "issuance_conflict"
        | "job_lease_lost";
    };

interface AssignmentRow {
  subscription_id: string;
  worker_id: string;
  service_url: string;
  vless_endpoint_metadata_json: string | null;
  expires_at: number | null;
}

interface ExistingCredentialRow {
  id: string;
  assignment_id: string | null;
  worker_id: string | null;
  credential_version: number;
  status: string;
  issuance_idempotency_key: string | null;
  issuance_request_fingerprint: string | null;
  issuance_fingerprint_key_version: number | null;
  rotated_from_credential_id: string | null;
}

interface IdempotencyRow extends ExistingCredentialRow {}

interface CommerceIssuanceLease {
  jobId: string;
  lockToken: string;
}

const SQLITE_NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";

function validCommerceIssuanceLease(lease: CommerceIssuanceLease): boolean {
  return typeof lease.jobId === "string" && lease.jobId.length > 0 &&
    lease.jobId.length <= 128 &&
    typeof lease.lockToken === "string" && lease.lockToken.length > 0 &&
    lease.lockToken.length <= 128;
}

async function ownsCommerceIssuanceLease(
  db: D1Database,
  lease: CommerceIssuanceLease,
  subscriptionId: string
): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS owned
      FROM commerce_provisioning_jobs
     WHERE id = ? AND subscription_id = ?
       AND status = 'processing' AND lock_token = ?
       AND locked_until > ${SQLITE_NOW_MS}
     LIMIT 1
  `).bind(lease.jobId, subscriptionId, lease.lockToken).first<{ owned: number }>();
  return row !== null;
}

function normalizeUuid(value: string): string | null {
  const compact = /^[a-fA-F0-9]{32}$/.test(value);
  const dashed =
    /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(value);
  if (!compact && !dashed) return null;
  return value.replace(/-/g, "").toLowerCase();
}

function validLookupKeys(keys: readonly CredentialLookupKey[]): boolean {
  const versions = new Set<number>();
  let activeCount = 0;
  for (const key of keys) {
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        typeof key.secret !== "string" || key.secret.length < 32 ||
        (key.status !== "active" && key.status !== "verify_only") ||
        versions.has(key.version)) return false;
    if (key.status === "active") activeCount += 1;
    versions.add(key.version);
  }
  return keys.length > 0 && activeCount === 1;
}

function validEncryptionKeys(keys: readonly CredentialCryptoKey[]): boolean {
  const versions = new Set<number>();
  let activeCount = 0;
  for (const key of keys) {
    if (!Number.isSafeInteger(key.version) || key.version <= 0 ||
        typeof key.secretBase64Url !== "string" ||
        (key.status !== "active" && key.status !== "verify_only") ||
        versions.has(key.version)) return false;
    if (key.status === "active") activeCount += 1;
    versions.add(key.version);
  }
  return keys.length > 0 && activeCount === 1;
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) {
    difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return difference === 0;
}

async function computeIssuanceFingerprint(
  input: IssueVlessCredentialInput,
  key: CredentialLookupKey
): Promise<string> {
  const payload = JSON.stringify({
    schemaVersion: 1,
    subscriptionId: input.subscriptionId,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    credentialType: "vless",
    vlessUserId: normalizeUuid(input.vlessUserId),
    configText: input.configText
  });
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(ISSUANCE_FINGERPRINT_DOMAIN + payload)
  );
  return Array.from(new Uint8Array(signature), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function validateInput(input: IssueVlessCredentialInput): boolean {
  return typeof input.subscriptionId === "string" &&
    input.subscriptionId.length > 0 && input.subscriptionId.length <= 128 &&
    typeof input.assignmentId === "string" &&
    input.assignmentId.length > 0 && input.assignmentId.length <= 128 &&
    typeof input.workerId === "string" &&
    input.workerId.length > 0 && input.workerId.length <= 128 &&
    normalizeUuid(input.vlessUserId) !== null &&
    typeof input.configText === "string" &&
    typeof input.idempotencyKey === "string" &&
    input.idempotencyKey.length >= 8 && input.idempotencyKey.length <= 128 &&
    Number.isSafeInteger(input.requestedAt) && input.requestedAt > 0;
}

async function readCredentialByIdempotencyKey(
  db: D1Database,
  idempotencyKey: string
): Promise<IdempotencyRow | null> {
  return db.prepare(`
    SELECT id, assignment_id, worker_id, credential_version, status,
           issuance_idempotency_key, issuance_request_fingerprint,
           issuance_fingerprint_key_version, rotated_from_credential_id
      FROM subscription_credentials
     WHERE issuance_idempotency_key = ?
     LIMIT 1
  `).bind(idempotencyKey).first<IdempotencyRow>();
}

async function readActiveCredential(
  db: D1Database,
  subscriptionId: string
): Promise<ExistingCredentialRow | null> {
  return db.prepare(`
    SELECT id, assignment_id, worker_id, credential_version, status,
           issuance_idempotency_key, issuance_request_fingerprint,
           issuance_fingerprint_key_version, rotated_from_credential_id
      FROM subscription_credentials
     WHERE subscription_id = ? AND status = 'active'
     LIMIT 1
  `).bind(subscriptionId).first<ExistingCredentialRow>();
}

async function isStillActive(
  db: D1Database,
  credentialId: string,
  assignmentId: string,
  now: number
): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS active
      FROM subscription_credentials c
      JOIN subscriptions s ON s.id = c.subscription_id
      JOIN users u ON u.id = s.customer_user_id
      JOIN worker_assignments a
        ON a.id = c.assignment_id
       AND a.subscription_id = c.subscription_id
       AND a.worker_id = c.worker_id
      JOIN workers w ON w.id = c.worker_id AND w.account_id = a.account_id
      JOIN cloudflare_accounts ca ON ca.id = w.account_id
     WHERE c.id = ?
       AND c.status = 'active'
       AND c.assignment_id = ?
       AND s.status = 'active'
       AND (s.starts_at IS NULL OR s.starts_at <= ?)
       AND (s.expires_at IS NULL OR s.expires_at > ?)
       AND u.status = 'active'
       AND a.status = 'active'
       AND w.status = 'active'
       AND ca.status = 'active'
     LIMIT 1
  `).bind(credentialId, assignmentId, now, now).first<{ active: number }>();
  return row?.active === 1;
}

function successResult(
  status: "issued" | "already_issued" | "already_active",
  row: ExistingCredentialRow,
  input: IssueVlessCredentialInput
): CredentialIssuanceResult {
  return {
    status,
    credentialId: row.id,
    subscriptionId: input.subscriptionId,
    assignmentId: row.assignment_id ?? input.assignmentId,
    workerId: row.worker_id ?? input.workerId,
    credentialVersion: row.credential_version,
    rotatedFromCredentialId: row.rotated_from_credential_id
  };
}

/**
 * Issues a recoverable VLESS credential for one active Worker Assignment.
 * Reissues for the same assignment are idempotent; a changed assignment
 * rotates the previous active credential atomically with the new insert.
 * Plaintext config is encrypted before any database write and never returned.
 */
async function issueVlessCredentialInternal(
  env: CredentialIssuanceEnv,
  input: IssueVlessCredentialInput,
  lease: CommerceIssuanceLease | null
): Promise<CredentialIssuanceResult> {
  if (!validateInput(input) || (lease !== null && !validCommerceIssuanceLease(lease))) {
    return { status: "rejected", code: "invalid_input" };
  }
  if (lease && !await ownsCommerceIssuanceLease(env.DB, lease, input.subscriptionId)) {
    return { status: "rejected", code: "job_lease_lost" };
  }
  if (!validLookupKeys(env.lookupKeys)) {
    return { status: "rejected", code: "lookup_key_unavailable" };
  }
  if (!validEncryptionKeys(env.encryptionKeys)) {
    return { status: "rejected", code: "encryption_key_unavailable" };
  }

  const activeLookupKey = env.lookupKeys.find(key => key.status === "active");
  if (!activeLookupKey) return { status: "rejected", code: "lookup_key_unavailable" };
  const fingerprint = await computeIssuanceFingerprint(input, activeLookupKey);

  const priorByIdempotency = await readCredentialByIdempotencyKey(
    env.DB,
    input.idempotencyKey
  );
  if (priorByIdempotency) {
    if (!priorByIdempotency.issuance_request_fingerprint ||
        priorByIdempotency.issuance_fingerprint_key_version === null) {
      return { status: "rejected", code: "idempotency_conflict" };
    }
    const originalKey = env.lookupKeys.find(
      key => key.version === priorByIdempotency.issuance_fingerprint_key_version
    );
    if (!originalKey) return { status: "rejected", code: "lookup_key_unavailable" };
    const replayFingerprint = await computeIssuanceFingerprint(input, originalKey);
    if (!constantTimeHexEqual(
      replayFingerprint,
      priorByIdempotency.issuance_request_fingerprint
    )) {
      return { status: "rejected", code: "idempotency_conflict" };
    }
    if (!priorByIdempotency.assignment_id ||
        !await isStillActive(
          env.DB,
          priorByIdempotency.id,
          priorByIdempotency.assignment_id,
          input.requestedAt
        )) {
      return { status: "rejected", code: "idempotency_replay_inactive" };
    }
    if (lease && !await ownsCommerceIssuanceLease(env.DB, lease, input.subscriptionId)) {
      return { status: "rejected", code: "job_lease_lost" };
    }
    return successResult("already_issued", priorByIdempotency, input);
  }

  const assignment = await env.DB.prepare(`
    SELECT s.id AS subscription_id, a.worker_id, w.service_url,
           w.vless_endpoint_metadata_json, s.expires_at
      FROM subscriptions s
      JOIN users u ON u.id = s.customer_user_id
      JOIN worker_assignments a
        ON a.subscription_id = s.id
       AND a.id = ?
       AND a.worker_id = ?
      JOIN workers w ON w.id = a.worker_id AND w.account_id = a.account_id
      JOIN cloudflare_accounts ca ON ca.id = w.account_id
     WHERE s.id = ?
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
     LIMIT 1
  `).bind(
    input.assignmentId,
    input.workerId,
    input.subscriptionId,
    input.requestedAt,
    input.requestedAt
  ).first<AssignmentRow>();

  if (!assignment ||
      assignment.subscription_id !== input.subscriptionId ||
      assignment.worker_id !== input.workerId) {
    return { status: "rejected", code: "subscription_or_assignment_inactive" };
  }

  if (!isVlessConfigBoundToServiceUrl(
    input.configText,
    input.vlessUserId,
    assignment.service_url,
    assignment.vless_endpoint_metadata_json
  )) {
    return { status: "rejected", code: "invalid_vless_config" };
  }

  const existing = await readActiveCredential(env.DB, input.subscriptionId);
  let rotatedFromCredentialId: string | null = null;
  if (existing) {
    if (existing.assignment_id === input.assignmentId) {
      if (!existing.issuance_request_fingerprint ||
          existing.issuance_fingerprint_key_version === null) {
        return { status: "rejected", code: "active_credential_conflict" };
      }
      const previousFingerprintKey = env.lookupKeys.find(
        key => key.version === existing.issuance_fingerprint_key_version
      );
      if (!previousFingerprintKey) {
        return { status: "rejected", code: "lookup_key_unavailable" };
      }
      const existingFingerprint = await computeIssuanceFingerprint(input, previousFingerprintKey);
      if (constantTimeHexEqual(existingFingerprint, existing.issuance_request_fingerprint)) {
        if (lease && !await ownsCommerceIssuanceLease(env.DB, lease, input.subscriptionId)) {
          return { status: "rejected", code: "job_lease_lost" };
        }
        return successResult("already_active", existing, input);
      }
      return { status: "rejected", code: "active_credential_conflict" };
    }
    rotatedFromCredentialId = existing.id;
  }

  const versionRow = await env.DB.prepare(`
    SELECT COALESCE(MAX(credential_version), 0) + 1 AS next_version
      FROM subscription_credentials
     WHERE subscription_id = ?
  `).bind(input.subscriptionId).first<{ next_version: number }>();
  const credentialVersion = versionRow?.next_version;
  if (typeof credentialVersion !== "number" ||
      !Number.isSafeInteger(credentialVersion) || credentialVersion <= 0) {
    return { status: "rejected", code: "issuance_conflict" };
  }

  const credentialId = `credential_${crypto.randomUUID()}`;
  const normalizedUserId = normalizeUuid(input.vlessUserId);
  if (!normalizedUserId) return { status: "rejected", code: "invalid_input" };

  const plaintext = JSON.stringify({
    schemaVersion: 1,
    credentialUserId: normalizedUserId,
    configText: input.configText
  });
  let encrypted;
  try {
    encrypted = await encryptCredentialPayload(
      plaintext,
      { credentialId, credentialVersion },
      env.encryptionKeys
    );
  } catch {
    return { status: "rejected", code: "encryption_key_unavailable" };
  }

  const lookupHash = await computeCredentialLookupHash(
    normalizedUserId,
    activeLookupKey.secret
  );

  const statements: D1PreparedStatement[] = [];
  const leaseGuardSql = lease ? `
    AND EXISTS (
      SELECT 1 FROM commerce_provisioning_jobs j
       WHERE j.id = ? AND j.subscription_id = ?
         AND j.status = 'processing' AND j.lock_token = ?
         AND j.locked_until > ${SQLITE_NOW_MS}
    )
  ` : "";

  if (rotatedFromCredentialId) {
    const rotationLeaseGuard = lease ? `
      AND EXISTS (
        SELECT 1 FROM commerce_provisioning_jobs j
         WHERE j.id = ? AND j.subscription_id = ?
           AND j.status = 'processing' AND j.lock_token = ?
           AND j.locked_until > ${SQLITE_NOW_MS}
      )
    ` : "";
    const rotationBindings: Array<string | number | null> = [
      rotatedFromCredentialId, input.subscriptionId, input.assignmentId
    ];
    if (lease) rotationBindings.push(lease.jobId, input.subscriptionId, lease.lockToken);
    statements.push(env.DB.prepare(`
      UPDATE subscription_credentials
         SET status = 'rotated'
       WHERE id = ?
         AND subscription_id = ?
         AND status = 'active'
         AND assignment_id IS NOT ?
         ${rotationLeaseGuard}
    `).bind(...rotationBindings));
  }

  const insertBindings: Array<string | number | null> = [
    credentialId,
    input.subscriptionId,
    encrypted.ciphertext,
    encrypted.keyVersion,
    credentialVersion,
    input.requestedAt,
    input.assignmentId,
    input.workerId,
    input.idempotencyKey,
    fingerprint,
    activeLookupKey.version,
    rotatedFromCredentialId,
    input.assignmentId,
    input.workerId,
    input.subscriptionId,
    input.requestedAt,
    input.requestedAt
  ];
  if (lease) insertBindings.push(lease.jobId, input.subscriptionId, lease.lockToken);
  statements.push(env.DB.prepare(`
    INSERT INTO subscription_credentials (
      id, subscription_id, credential_type, credential_ciphertext,
      credential_key_version, credential_version, status, created_at,
      assignment_id, worker_id, issuance_idempotency_key,
      issuance_request_fingerprint, issuance_fingerprint_key_version,
      rotated_from_credential_id
    )
    SELECT ?, ?, 'vless', ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1
         FROM subscriptions s
         JOIN users u ON u.id = s.customer_user_id
         JOIN worker_assignments a
           ON a.subscription_id = s.id
          AND a.id = ?
          AND a.worker_id = ?
         JOIN workers w ON w.id = a.worker_id AND w.account_id = a.account_id
         JOIN cloudflare_accounts ca ON ca.id = w.account_id
        WHERE s.id = ?
          AND s.status = 'active'
          AND (s.starts_at IS NULL OR s.starts_at <= ?)
          AND (s.expires_at IS NULL OR s.expires_at > ?)
          AND u.status = 'active'
          AND a.status = 'active'
          AND w.status = 'active'
          AND ca.status = 'active'
     )
     ${leaseGuardSql}
  `.replace("AND s.id = ?\n          AND s.status", "AND s.id = ?\n          AND s.status")).bind(...insertBindings));

  const lookupBindings: Array<string | number | null> = [
    credentialId, activeLookupKey.version, lookupHash, input.requestedAt,
    credentialId, input.subscriptionId, input.idempotencyKey
  ];
  if (lease) lookupBindings.push(lease.jobId, input.subscriptionId, lease.lockToken);
  statements.push(env.DB.prepare(`
    INSERT INTO subscription_credential_lookup_hashes (
      credential_id, key_version, lookup_hash, created_at
    )
    SELECT ?, ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM subscription_credentials c
        WHERE c.id = ? AND c.subscription_id = ?
          AND c.issuance_idempotency_key = ? AND c.status = 'active'
     )
     ${leaseGuardSql}
  `).bind(...lookupBindings));

  if (lease) {
    // D1 batch is transactional. A failed foreign-key insert is a constraint-
    // backed assertion: if the lease disappears during the batch, it aborts
    // the transaction and rolls back rotation, credential, and lookup writes.
    statements.push(env.DB.prepare(`
      INSERT INTO subscription_credential_lookup_hashes (
        credential_id, key_version, lookup_hash, created_at
      )
      SELECT ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM commerce_provisioning_jobs j
          WHERE j.id = ? AND j.subscription_id = ?
            AND j.status = 'processing' AND j.lock_token = ?
            AND j.locked_until > ${SQLITE_NOW_MS}
       )
    `).bind(
      "__viran_lease_guard__" + lease.jobId,
      activeLookupKey.version,
      "0".repeat(64),
      input.requestedAt,
      lease.jobId,
      input.subscriptionId,
      lease.lockToken
    ));
  }

  try {
    await env.DB.batch(statements);
  } catch {
    if (lease && !await ownsCommerceIssuanceLease(env.DB, lease, input.subscriptionId)) {
      return { status: "rejected", code: "job_lease_lost" };
    }
    const concurrent = await readCredentialByIdempotencyKey(env.DB, input.idempotencyKey);
    if (concurrent?.issuance_request_fingerprint &&
        concurrent.issuance_fingerprint_key_version !== null) {
      const concurrentKey = env.lookupKeys.find(
        key => key.version === concurrent.issuance_fingerprint_key_version
      );
      if (!concurrentKey) return { status: "rejected", code: "lookup_key_unavailable" };
      const concurrentFingerprint = await computeIssuanceFingerprint(input, concurrentKey);
      if (!constantTimeHexEqual(
        concurrentFingerprint,
        concurrent.issuance_request_fingerprint
      )) {
        return { status: "rejected", code: "idempotency_conflict" };
      }
      if (!concurrent.assignment_id ||
          !await isStillActive(
            env.DB,
            concurrent.id,
            concurrent.assignment_id,
            input.requestedAt
          )) {
        return { status: "rejected", code: "idempotency_replay_inactive" };
      }
      if (lease && !await ownsCommerceIssuanceLease(env.DB, lease, input.subscriptionId)) {
        return { status: "rejected", code: "job_lease_lost" };
      }
      return successResult("already_issued", concurrent, input);
    }
    return { status: "rejected", code: "issuance_conflict" };
  }

  const issued = await readCredentialByIdempotencyKey(env.DB, input.idempotencyKey);
  if (!issued || issued.id !== credentialId ||
      !issued.assignment_id ||
      !await isStillActive(env.DB, credentialId, input.assignmentId, input.requestedAt)) {
    return { status: "rejected", code: "issuance_conflict" };
  }

  if (lease && !await ownsCommerceIssuanceLease(env.DB, lease, input.subscriptionId)) {
    return { status: "rejected", code: "job_lease_lost" };
  }
  return successResult("issued", issued, input);
}

export function issueVlessCredential(
  env: CredentialIssuanceEnv,
  input: IssueVlessCredentialInput
): Promise<CredentialIssuanceResult> {
  return issueVlessCredentialInternal(env, input, null);
}

/**
 * Commerce issuance is fenced by the exact processing Job lease at the D1
 * write boundary. A reclaimed runner may replay the same idempotency key with
 * its new token, but a stale token cannot rotate or create a credential.
 */
export function issueVlessCredentialForCommerceJob(
  env: CredentialIssuanceEnv,
  input: CommerceJobCredentialIssuanceInput
): Promise<CredentialIssuanceResult> {
  const { jobId, lockToken, ...credentialInput } = input;
  return issueVlessCredentialInternal(env, credentialInput, { jobId, lockToken });
}
