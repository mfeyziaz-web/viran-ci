import type {
  CommerceCredentialIntentIdentity,
  EncryptedCommerceCredentialIntent
} from "./commerce-credential-intent-crypto";

const MAX_ID_CHARS = 128;
const MAX_CIPHERTEXT_CHARS = 32 * 1024;

export interface StoredCommerceCredentialIntent extends CommerceCredentialIntentIdentity {
  status: "prepared" | "issued";
  ciphertext: string;
  keyVersion: number;
  credentialId: string | null;
  createdAt: number;
  updatedAt: number;
  issuedAt: number | null;
}

export type PersistCommerceCredentialIntentResult =
  | { status: "stored" | "existing"; intent: StoredCommerceCredentialIntent }
  | { status: "lease_lost" }
  | { status: "identity_conflict" };

export type MarkCommerceCredentialIntentIssuedResult =
  | { status: "issued" | "already_issued"; intent: StoredCommerceCredentialIntent }
  | { status: "lease_lost" }
  | { status: "identity_conflict" };

interface IntentRow {
  id: string;
  jobId: string;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  endpointRevision: string;
  payloadCiphertext: string;
  keyVersion: number;
  status: "prepared" | "issued";
  credentialId: string | null;
  createdAt: number;
  updatedAt: number;
  issuedAt: number | null;
}

function validId(value: string): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS;
}

function validIdentity(identity: CommerceCredentialIntentIdentity): boolean {
  return validId(identity.intentId) && validId(identity.jobId) &&
    validId(identity.subscriptionId) && validId(identity.assignmentId) &&
    validId(identity.workerId) && validId(identity.endpointRevision);
}

function validLease(lockToken: string, now: number): boolean {
  return validId(lockToken) && Number.isSafeInteger(now) && now >= 0;
}

function toIntent(row: IntentRow): StoredCommerceCredentialIntent {
  return {
    intentId: row.id,
    jobId: row.jobId,
    subscriptionId: row.subscriptionId,
    assignmentId: row.assignmentId,
    workerId: row.workerId,
    endpointRevision: row.endpointRevision,
    status: row.status,
    ciphertext: row.payloadCiphertext,
    keyVersion: row.keyVersion,
    credentialId: row.credentialId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    issuedAt: row.issuedAt
  };
}

async function readOwnedIntent(
  db: D1Database,
  jobId: string,
  lockToken: string,
  now: number
): Promise<StoredCommerceCredentialIntent | null> {
  const row = await db.prepare(`
    SELECT i.id, i.job_id AS jobId, i.subscription_id AS subscriptionId,
           i.assignment_id AS assignmentId, i.worker_id AS workerId,
           i.endpoint_revision AS endpointRevision,
           i.payload_ciphertext AS payloadCiphertext,
           i.key_version AS keyVersion, i.status,
           i.credential_id AS credentialId, i.created_at AS createdAt,
           i.updated_at AS updatedAt, i.issued_at AS issuedAt
      FROM commerce_credential_issuance_intents i
      JOIN commerce_provisioning_jobs j ON j.id = i.job_id
     WHERE i.job_id = ?
       AND j.status = 'processing'
       AND j.lock_token = ?
       AND j.locked_until > ?
     LIMIT 1
  `).bind(jobId, lockToken, now).first<IntentRow>();
  return row ? toIntent(row) : null;
}

async function ownsLiveLease(
  db: D1Database,
  jobId: string,
  lockToken: string,
  now: number
): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS owned FROM commerce_provisioning_jobs
     WHERE id = ? AND status = 'processing'
       AND lock_token = ? AND locked_until > ?
     LIMIT 1
  `).bind(jobId, lockToken, now).first<{ owned: number }>();
  return row !== null;
}

/**
 * Persists the encrypted winner for a Job under its current fenced lease.
 * Concurrent builders may supply different ciphertexts; only the row that
 * wins the unique job_id constraint is returned to every valid lease owner.
 * The caller must decrypt and use the returned row, never its local candidate.
 */
export async function persistCommerceCredentialIntent(
  db: D1Database,
  input: {
    identity: CommerceCredentialIntentIdentity;
    encrypted: EncryptedCommerceCredentialIntent;
    lockToken: string;
    now: number;
  }
): Promise<PersistCommerceCredentialIntentResult> {
  const { identity, encrypted, lockToken, now } = input;
  if (!validIdentity(identity) || !validLease(lockToken, now) ||
      !encrypted || typeof encrypted.ciphertext !== "string" ||
      encrypted.ciphertext.length === 0 ||
      encrypted.ciphertext.length > MAX_CIPHERTEXT_CHARS ||
      !Number.isSafeInteger(encrypted.keyVersion) || encrypted.keyVersion <= 0) {
    throw new Error("invalid_commerce_credential_intent_input");
  }

  await db.prepare(`
    INSERT OR IGNORE INTO commerce_credential_issuance_intents (
      id, job_id, subscription_id, assignment_id, worker_id,
      endpoint_revision, payload_ciphertext, key_version, status,
      created_at, updated_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?
     WHERE EXISTS (
       SELECT 1 FROM commerce_provisioning_jobs j
        WHERE j.id = ? AND j.subscription_id = ?
          AND j.status = 'processing' AND j.lock_token = ?
          AND j.locked_until > ?
     )
       AND EXISTS (
       SELECT 1 FROM worker_assignments a
        WHERE a.id = ? AND a.subscription_id = ?
          AND a.worker_id = ? AND a.status = 'active'
     )
  `).bind(
    identity.intentId, identity.jobId, identity.subscriptionId,
    identity.assignmentId, identity.workerId, identity.endpointRevision,
    encrypted.ciphertext, encrypted.keyVersion, now, now,
    identity.jobId, identity.subscriptionId, lockToken, now,
    identity.assignmentId, identity.subscriptionId, identity.workerId
  ).run();

  const stored = await readOwnedIntent(db, identity.jobId, lockToken, now);
  if (!stored) {
    return await ownsLiveLease(db, identity.jobId, lockToken, now)
      ? { status: "identity_conflict" }
      : { status: "lease_lost" };
  }

  if (stored.subscriptionId !== identity.subscriptionId ||
      stored.assignmentId !== identity.assignmentId ||
      stored.workerId !== identity.workerId ||
      stored.endpointRevision !== identity.endpointRevision) {
    return { status: "identity_conflict" };
  }

  return {
    status: stored.intentId === identity.intentId ? "stored" : "existing",
    intent: stored
  };
}

/**
 * Marks an intent issued only after the caller has confirmed the matching
 * credential through the ownership-scoped Resolver. The SQL trigger also
 * requires an active Credential bound to this exact Subscription/Assignment/Worker.
 */
export async function markCommerceCredentialIntentIssued(
  db: D1Database,
  input: {
    jobId: string;
    intentId: string;
    lockToken: string;
    credentialId: string;
    now: number;
  }
): Promise<MarkCommerceCredentialIntentIssuedResult> {
  if (!validId(input.jobId) || !validId(input.intentId) ||
      !validId(input.credentialId) || !validLease(input.lockToken, input.now)) {
    throw new Error("invalid_commerce_credential_intent_issue_input");
  }

  await db.prepare(`
    UPDATE commerce_credential_issuance_intents
       SET status = 'issued', credential_id = ?, issued_at = ?, updated_at = ?
     WHERE id = ? AND job_id = ? AND status = 'prepared'
       AND credential_id IS NULL AND issued_at IS NULL
       AND EXISTS (
         SELECT 1 FROM commerce_provisioning_jobs j
          WHERE j.id = commerce_credential_issuance_intents.job_id
            AND j.status = 'processing' AND j.lock_token = ?
            AND j.locked_until > ?
       )
  `).bind(
    input.credentialId, input.now, input.now, input.intentId, input.jobId,
    input.lockToken, input.now
  ).run();

  const stored = await readOwnedIntent(db, input.jobId, input.lockToken, input.now);
  if (!stored) return { status: "lease_lost" };
  if (stored.intentId !== input.intentId ||
      stored.status !== "issued" ||
      stored.credentialId !== input.credentialId) {
    return { status: "identity_conflict" };
  }
  return { status: "issued", intent: stored };
}
