const CHALLENGE_DOMAIN = new TextEncoder().encode("VIRAN-DP-KEY-CHALLENGE-V1\0");
const CHALLENGE_CONTRACT_VERSION = 1;
const encoder = new TextEncoder();

export interface DataPlaneRegistryBindings {
  DB: D1Database;
}

type ActorType = "admin" | "system" | "provisioner";
type ChallengePurpose = "enrollment" | "rotation";

export type DataPlaneRegistryResult<T extends string> =
  | { status: T; sourceInstanceId: string; keyId: string; keyVersion: number; challengeId: string; nonce: string; expiresAt: number }
  | { status: "rejected"; code: string };

export interface BeginSourceEnrollmentInput {
  accountId: string;
  workerId: string;
  sourceInstanceId: string;
  keyId: string;
  challengeId: string;
  nonce: string;
  publicKeyRaw: Uint8Array;
  operationId: string;
  actorType?: ActorType;
  actorUserId?: string | null;
  nowMs: number;
  challengeTtlMs?: number;
}

export interface BeginKeyRotationInput {
  sourceInstanceId: string;
  keyId: string;
  challengeId: string;
  nonce: string;
  publicKeyRaw: Uint8Array;
  operationId: string;
  actorType?: ActorType;
  actorUserId?: string | null;
  nowMs: number;
  challengeTtlMs?: number;
}

export interface CompleteKeyChallengeInput {
  challengeId: string;
  nonce: string;
  signature: string;
  nowMs: number;
  operationId: string;
  verifyOldKeyUntil?: number;
}

interface ChallengeRecord {
  challenge_id: string;
  source_instance_id: string;
  key_id: string;
  key_version: number;
  purpose: ChallengePurpose;
  nonce_hash: string;
  contract_version: number;
  issued_at: number;
  expires_at: number;
  result: string;
  source_status: string;
  key_status: string;
  public_key_raw: ArrayBuffer;
  completion_operation_id: string | null;
  completion_fingerprint: string | null;
  completion_result: "activated" | "rotated" | null;
}

function isId(value: unknown, min = 8, max = 128): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function actorIsValid(actorType: ActorType, actorUserId: string | null | undefined): boolean {
  return actorType === "admin"
    ? isId(actorUserId, 1, 128)
    : actorUserId == null;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string, expectedLength: number): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 256) return null;
  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    return bytes.length === expectedLength && toBase64Url(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", asArrayBuffer(bytes));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function concat(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

/**
 * The signed bytes are domain || UTF8(JSON.stringify(fixed ordered tuple)).
 * The tuple order is: contractVersion, purpose, sourceInstanceId, keyId,
 * keyVersion, expiresAt, nonce. No caller-supplied JSON is signed.
 */
export function buildDataPlaneKeyChallengeMessage(input: {
  purpose: ChallengePurpose;
  sourceInstanceId: string;
  keyId: string;
  keyVersion: number;
  expiresAt: number;
  nonce: string;
}): Uint8Array {
  const tuple = JSON.stringify([
    CHALLENGE_CONTRACT_VERSION,
    input.purpose,
    input.sourceInstanceId,
    input.keyId,
    input.keyVersion,
    input.expiresAt,
    input.nonce
  ]);
  return concat([CHALLENGE_DOMAIN, encoder.encode(tuple)]);
}

function validPublicKey(value: Uint8Array): boolean {
  return value instanceof Uint8Array && value.byteLength === 32;
}

function validTtl(ttl: number): boolean {
  return Number.isSafeInteger(ttl) && ttl >= 30_000 && ttl <= 10 * 60_000;
}

function eventStatement(
  db: D1Database,
  input: {
    sourceInstanceId: string;
    keyId?: string | null;
    eventType: string;
    actorType: ActorType;
    actorUserId?: string | null;
    operationId: string;
    occurredAt: number;
    dedupeKey: string;
    metadata?: Record<string, string | number | boolean>;
  }
): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO data_plane_source_events (
      event_id, event_dedupe_key, source_instance_id, key_id,
      event_type, actor_type, actor_user_id, operation_id,
      occurred_at, safe_metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    crypto.randomUUID(),
    input.dedupeKey,
    input.sourceInstanceId,
    input.keyId ?? null,
    input.eventType,
    input.actorType,
    input.actorUserId ?? null,
    input.operationId,
    input.occurredAt,
    input.metadata ? JSON.stringify(input.metadata) : null
  );
}

function batchSucceeded(results: D1Result[]): boolean {
  return results.every(result => result.success && result.meta.changes >= 1);
}

async function requestFingerprint(parts: unknown[]): Promise<string> {
  return sha256Hex(encoder.encode(JSON.stringify(parts)));
}

interface ChallengeIssueRecord {
  source_instance_id: string;
  key_id: string;
  key_version: number;
  challenge_id: string;
  expires_at: number;
  request_fingerprint: string | null;
}

async function findChallengeByOperation(
  db: D1Database,
  operationId: string
): Promise<ChallengeIssueRecord | null> {
  return db.prepare(`
    SELECT source_instance_id, key_id, key_version, challenge_id, expires_at,
           request_fingerprint
      FROM data_plane_key_challenges
     WHERE operation_id = ?
  `).bind(operationId).first<ChallengeIssueRecord>();
}

function challengeResult(row: {
  source_instance_id: string;
  key_id: string;
  key_version: number;
  challenge_id: string;
  expires_at: number;
}, nonce: string): DataPlaneRegistryResult<"challenge_issued"> {
  return {
    status: "challenge_issued",
    sourceInstanceId: row.source_instance_id,
    keyId: row.key_id,
    keyVersion: row.key_version,
    challengeId: row.challenge_id,
    nonce,
    expiresAt: row.expires_at
  };
}

export async function beginDataPlaneSourceEnrollment(
  env: DataPlaneRegistryBindings,
  input: BeginSourceEnrollmentInput
): Promise<DataPlaneRegistryResult<"challenge_issued">> {
  const ttl = input.challengeTtlMs ?? 120_000;
  const actorType = input.actorType ?? "system";
  const actorUserId = input.actorUserId ?? null;
  if (!isId(input.accountId) || !isId(input.workerId) ||
      !isId(input.operationId) || !isTimestamp(input.nowMs) ||
      !isId(input.sourceInstanceId, 16) || !isId(input.keyId, 16) ||
      !isId(input.challengeId, 16) || !validPublicKey(input.publicKeyRaw) ||
      !validTtl(ttl) || !actorIsValid(actorType, actorUserId)) {
    return { status: "rejected", code: "invalid_input" };
  }
  const nonceBytes = fromBase64Url(input.nonce, 32);
  if (!nonceBytes) return { status: "rejected", code: "invalid_nonce" };
  const expiresAt = input.nowMs + ttl;
  if (!Number.isSafeInteger(expiresAt)) return { status: "rejected", code: "invalid_expiry" };

  const nonceHash = await sha256Hex(nonceBytes);
  const publicKeyHash = await sha256Hex(input.publicKeyRaw);
  const fingerprint = await requestFingerprint([
    "enrollment", input.accountId, input.workerId, input.sourceInstanceId,
    input.keyId, input.challengeId, nonceHash, publicKeyHash, ttl, actorType, actorUserId
  ]);
  const db = env.DB;
  const existing = await findChallengeByOperation(db, input.operationId);
  if (existing) {
    return existing.request_fingerprint === fingerprint
      ? challengeResult(existing, input.nonce)
      : { status: "rejected", code: "idempotency_conflict" };
  }

  try {
    const results = await db.batch([
      db.prepare(`
        INSERT INTO data_plane_source_instances (
          source_instance_id, account_id, worker_id, status,
          created_at, updated_at, created_by_user_id
        ) VALUES (?, ?, ?, 'provisioning', ?, ?, ?)
      `).bind(input.sourceInstanceId, input.accountId, input.workerId,
        input.nowMs, input.nowMs, actorUserId),
      db.prepare(`
        INSERT INTO data_plane_signing_keys (
          key_id, source_instance_id, key_version, algorithm,
          public_key_raw, status, created_at
        ) VALUES (?, ?, 1, 'Ed25519', ?, 'pending', ?)
      `).bind(input.keyId, input.sourceInstanceId, input.publicKeyRaw, input.nowMs),
      db.prepare(`
        INSERT INTO data_plane_key_challenges (
          challenge_id, source_instance_id, key_id, key_version, purpose,
          nonce_hash, contract_version, issued_at, expires_at, result,
          operation_id, request_fingerprint
        ) VALUES (?, ?, ?, 1, 'enrollment', ?, ?, ?, ?, 'pending', ?, ?)
      `).bind(input.challengeId, input.sourceInstanceId, input.keyId, nonceHash,
        CHALLENGE_CONTRACT_VERSION, input.nowMs, expiresAt, input.operationId, fingerprint),
      eventStatement(db, {
        sourceInstanceId: input.sourceInstanceId, eventType: "source_created",
        actorType, actorUserId, operationId: input.operationId, occurredAt: input.nowMs,
        dedupeKey: `${input.operationId}:source_created`
      }),
      eventStatement(db, {
        sourceInstanceId: input.sourceInstanceId, keyId: input.keyId,
        eventType: "key_registered", actorType, actorUserId,
        operationId: input.operationId, occurredAt: input.nowMs,
        dedupeKey: `${input.operationId}:key_registered`,
        metadata: { keyVersion: 1, purpose: "enrollment" }
      })
    ]);
    if (!batchSucceeded(results)) {
      const raced = await findChallengeByOperation(db, input.operationId);
      if (raced?.request_fingerprint === fingerprint) return challengeResult(raced, input.nonce);
      return { status: "rejected", code: raced ? "idempotency_conflict" : "enrollment_not_committed" };
    }
  } catch {
    const raced = await findChallengeByOperation(db, input.operationId);
    if (raced?.request_fingerprint === fingerprint) return challengeResult(raced, input.nonce);
    return { status: "rejected", code: raced ? "idempotency_conflict" : "enrollment_conflict" };
  }

  return challengeResult({
    source_instance_id: input.sourceInstanceId,
    key_id: input.keyId,
    key_version: 1,
    challenge_id: input.challengeId,
    expires_at: expiresAt
  }, input.nonce);
}
export async function beginDataPlaneKeyRotation(
  env: DataPlaneRegistryBindings,
  input: BeginKeyRotationInput
): Promise<DataPlaneRegistryResult<"challenge_issued">> {
  const ttl = input.challengeTtlMs ?? 120_000;
  const actorType = input.actorType ?? "system";
  const actorUserId = input.actorUserId ?? null;
  if (!isId(input.sourceInstanceId, 16) || !isId(input.keyId, 16) ||
      !isId(input.challengeId, 16) || !isId(input.operationId) ||
      !isTimestamp(input.nowMs) || !validPublicKey(input.publicKeyRaw) ||
      !validTtl(ttl) || !actorIsValid(actorType, actorUserId)) {
    return { status: "rejected", code: "invalid_input" };
  }
  const nonceBytes = fromBase64Url(input.nonce, 32);
  if (!nonceBytes) return { status: "rejected", code: "invalid_nonce" };
  const nonceHash = await sha256Hex(nonceBytes);
  const publicKeyHash = await sha256Hex(input.publicKeyRaw);
  const fingerprint = await requestFingerprint([
    "rotation", input.sourceInstanceId, input.keyId, input.challengeId,
    nonceHash, publicKeyHash, ttl, actorType, actorUserId
  ]);
  const db = env.DB;
  const existing = await findChallengeByOperation(db, input.operationId);
  if (existing) {
    return existing.request_fingerprint === fingerprint
      ? challengeResult(existing, input.nonce)
      : { status: "rejected", code: "idempotency_conflict" };
  }

  const source = await db.prepare(`
    SELECT source_instance_id, status FROM data_plane_source_instances
     WHERE source_instance_id = ?
  `).bind(input.sourceInstanceId).first<{ source_instance_id: string; status: string }>();
  if (!source || source.status !== "active") {
    return { status: "rejected", code: "source_not_active" };
  }

  const versionRow = await db.prepare(`
    SELECT COALESCE(MAX(key_version), 0) AS max_version
      FROM data_plane_signing_keys WHERE source_instance_id = ?
  `).bind(input.sourceInstanceId).first<{ max_version: number }>();
  const keyVersion = (versionRow?.max_version ?? 0) + 1;
  if (!Number.isSafeInteger(keyVersion)) return { status: "rejected", code: "key_version_exhausted" };
  const expiresAt = input.nowMs + ttl;
  if (!Number.isSafeInteger(expiresAt)) return { status: "rejected", code: "invalid_expiry" };

  try {
    const results = await db.batch([
      db.prepare(`
        INSERT INTO data_plane_signing_keys (
          key_id, source_instance_id, key_version, algorithm,
          public_key_raw, status, created_at
        ) VALUES (?, ?, ?, 'Ed25519', ?, 'pending', ?)
      `).bind(input.keyId, input.sourceInstanceId, keyVersion, input.publicKeyRaw, input.nowMs),
      db.prepare(`
        INSERT INTO data_plane_key_challenges (
          challenge_id, source_instance_id, key_id, key_version, purpose,
          nonce_hash, contract_version, issued_at, expires_at, result,
          operation_id, request_fingerprint
        ) VALUES (?, ?, ?, ?, 'rotation', ?, ?, ?, ?, 'pending', ?, ?)
      `).bind(input.challengeId, input.sourceInstanceId, input.keyId, keyVersion,
        nonceHash, CHALLENGE_CONTRACT_VERSION, input.nowMs, expiresAt,
        input.operationId, fingerprint),
      eventStatement(db, {
        sourceInstanceId: input.sourceInstanceId, keyId: input.keyId,
        eventType: "key_registered", actorType, actorUserId,
        operationId: input.operationId, occurredAt: input.nowMs,
        dedupeKey: `${input.operationId}:key_registered`,
        metadata: { keyVersion, purpose: "rotation" }
      })
    ]);
    if (!batchSucceeded(results)) {
      const raced = await findChallengeByOperation(db, input.operationId);
      if (raced?.request_fingerprint === fingerprint) return challengeResult(raced, input.nonce);
      return { status: "rejected", code: raced ? "idempotency_conflict" : "rotation_not_committed" };
    }
  } catch {
    const raced = await findChallengeByOperation(db, input.operationId);
    if (raced?.request_fingerprint === fingerprint) return challengeResult(raced, input.nonce);
    return { status: "rejected", code: raced ? "idempotency_conflict" : "rotation_conflict" };
  }

  return challengeResult({
    source_instance_id: input.sourceInstanceId,
    key_id: input.keyId,
    key_version: keyVersion,
    challenge_id: input.challengeId,
    expires_at: expiresAt
  }, input.nonce);
}
export async function completeDataPlaneKeyChallenge(
  env: DataPlaneRegistryBindings,
  input: CompleteKeyChallengeInput
): Promise<{ status: "activated" | "rotated" | "rejected"; code?: string }> {
  if (!isId(input.challengeId, 16) || !isId(input.operationId) ||
      !isTimestamp(input.nowMs) || typeof input.signature !== "string") {
    return { status: "rejected", code: "invalid_input" };
  }
  const nonceBytes = fromBase64Url(input.nonce, 32);
  const signature = fromBase64Url(input.signature, 64);
  if (!nonceBytes || !signature) return { status: "rejected", code: "invalid_challenge_proof" };
  const nonceHash = await sha256Hex(nonceBytes);

  const db = env.DB;
  const record = await db.prepare(`
    SELECT c.challenge_id, c.source_instance_id, c.key_id, c.key_version,
           c.purpose, c.nonce_hash, c.contract_version, c.issued_at,
           c.expires_at, c.result, c.completion_operation_id,
           c.completion_fingerprint, c.completion_result,
           s.status AS source_status, k.status AS key_status, k.public_key_raw
      FROM data_plane_key_challenges c
      JOIN data_plane_source_instances s ON s.source_instance_id = c.source_instance_id
      JOIN data_plane_signing_keys k ON k.key_id = c.key_id
                                    AND k.source_instance_id = c.source_instance_id
                                    AND k.key_version = c.key_version
     WHERE c.challenge_id = ?
  `).bind(input.challengeId).first<ChallengeRecord>();

  if (!record || record.nonce_hash !== nonceHash ||
      record.contract_version !== CHALLENGE_CONTRACT_VERSION) {
    return { status: "rejected", code: "challenge_not_usable" };
  }
  if (record.purpose === "rotation" && !isTimestamp(input.verifyOldKeyUntil)) {
    return { status: "rejected", code: "invalid_old_key_verify_window" };
  }
  if (record.purpose === "enrollment" && input.verifyOldKeyUntil !== undefined) {
    return { status: "rejected", code: "unexpected_old_key_verify_window" };
  }

  const signatureHash = await sha256Hex(signature);
  const completionFingerprint = await requestFingerprint([
    "complete", record.challenge_id, nonceHash, signatureHash,
    record.purpose === "rotation" ? input.verifyOldKeyUntil : null
  ]);
  const expectedMessage = buildDataPlaneKeyChallengeMessage({
    purpose: record.purpose,
    sourceInstanceId: record.source_instance_id,
    keyId: record.key_id,
    keyVersion: record.key_version,
    expiresAt: record.expires_at,
    nonce: input.nonce
  });
  let verified = false;
  try {
    const publicKeyBytes = new Uint8Array(record.public_key_raw);
    if (publicKeyBytes.byteLength !== 32) {
      return { status: "rejected", code: "invalid_registered_public_key" };
    }
    const publicKey = await crypto.subtle.importKey(
      "raw", asArrayBuffer(publicKeyBytes), { name: "Ed25519" }, false, ["verify"]
    );
    verified = await crypto.subtle.verify(
      { name: "Ed25519" }, publicKey, asArrayBuffer(signature), asArrayBuffer(expectedMessage)
    );
  } catch {
    return { status: "rejected", code: "challenge_verification_failed" };
  }
  if (!verified) return { status: "rejected", code: "invalid_challenge_proof" };

  if (record.result === "verified") {
    if (record.completion_operation_id === input.operationId &&
        record.completion_fingerprint === completionFingerprint &&
        record.completion_result) {
      return { status: record.completion_result };
    }
    return { status: "rejected", code: "challenge_already_completed" };
  }
  if (record.result !== "pending" || record.key_status !== "pending") {
    return { status: "rejected", code: "challenge_not_usable" };
  }
  if (input.nowMs < record.issued_at || input.nowMs >= record.expires_at) {
    return { status: "rejected", code: "challenge_expired" };
  }
  if ((record.purpose === "enrollment" && record.source_status !== "provisioning") ||
      (record.purpose === "rotation" && record.source_status !== "active")) {
    return { status: "rejected", code: "source_state_mismatch" };
  }
  if (record.purpose === "rotation" && input.verifyOldKeyUntil! <= input.nowMs) {
    return { status: "rejected", code: "invalid_old_key_verify_window" };
  }

  const actorType: ActorType = "system";
  const common = {
    sourceInstanceId: record.source_instance_id,
    actorType,
    operationId: input.operationId,
    occurredAt: input.nowMs
  };
  const completionResult = record.purpose === "enrollment" ? "activated" : "rotated";
  const statements: D1PreparedStatement[] = [
    db.prepare(`
      UPDATE data_plane_key_challenges
         SET result = 'verified', consumed_at = ?,
             completion_operation_id = ?, completion_fingerprint = ?,
             completion_result = ?
       WHERE challenge_id = ? AND result = 'pending'
         AND nonce_hash = ? AND expires_at > ?
    `).bind(input.nowMs, input.operationId, completionFingerprint,
      completionResult, record.challenge_id, nonceHash, input.nowMs)
  ];

  if (record.purpose === "enrollment") {
    statements.push(
      db.prepare(`
        UPDATE data_plane_signing_keys
           SET status = 'active', activated_at = ?
         WHERE key_id = ? AND source_instance_id = ? AND status = 'pending'
      `).bind(input.nowMs, record.key_id, record.source_instance_id),
      db.prepare(`
        UPDATE data_plane_source_instances
           SET status = 'active', activated_at = ?, updated_at = ?
         WHERE source_instance_id = ? AND status = 'provisioning'
      `).bind(input.nowMs, input.nowMs, record.source_instance_id),
      eventStatement(db, { ...common, keyId: record.key_id, eventType: "challenge_verified",
        dedupeKey: `${record.challenge_id}:challenge_verified` }),
      eventStatement(db, { ...common, keyId: record.key_id, eventType: "key_activated",
        dedupeKey: `${record.challenge_id}:key_activated` }),
      eventStatement(db, { ...common, eventType: "source_activated",
        dedupeKey: `${record.challenge_id}:source_activated` })
    );
  } else {
    const oldKey = await db.prepare(`
      SELECT key_id FROM data_plane_signing_keys
       WHERE source_instance_id = ? AND status = 'active'
    `).bind(record.source_instance_id).first<{ key_id: string }>();
    if (!oldKey) return { status: "rejected", code: "active_key_missing" };

    statements.push(
      db.prepare(`
        UPDATE data_plane_signing_keys
           SET status = 'verify_only', verify_until = ?
         WHERE key_id = ? AND source_instance_id = ? AND status = 'active'
      `).bind(input.verifyOldKeyUntil, oldKey.key_id, record.source_instance_id),
      db.prepare(`
        UPDATE data_plane_signing_keys
           SET status = 'active', activated_at = ?
         WHERE key_id = ? AND source_instance_id = ? AND status = 'pending'
      `).bind(input.nowMs, record.key_id, record.source_instance_id),
      eventStatement(db, { ...common, keyId: record.key_id, eventType: "challenge_verified",
        dedupeKey: `${record.challenge_id}:challenge_verified` }),
      eventStatement(db, { ...common, keyId: oldKey.key_id, eventType: "key_verify_only",
        dedupeKey: `${record.challenge_id}:key_verify_only`,
        metadata: { verifyUntil: input.verifyOldKeyUntil! } }),
      eventStatement(db, { ...common, keyId: record.key_id, eventType: "key_rotated",
        dedupeKey: `${record.challenge_id}:key_rotated`, metadata: { previousKeyId: oldKey.key_id } })
    );
  }

  const readCommittedResult = async (): Promise<"activated" | "rotated" | null> => {
    const committed = await db.prepare(`
      SELECT result, completion_operation_id, completion_fingerprint, completion_result
        FROM data_plane_key_challenges WHERE challenge_id = ?
    `).bind(record.challenge_id).first<{
      result: string; completion_operation_id: string | null;
      completion_fingerprint: string | null; completion_result: "activated" | "rotated" | null
    }>();
    return committed?.result === "verified" &&
      committed.completion_operation_id === input.operationId &&
      committed.completion_fingerprint === completionFingerprint
      ? committed.completion_result
      : null;
  };

  try {
    const results = await db.batch(statements);
    if (!batchSucceeded(results)) {
      const replay = await readCommittedResult();
      return replay ? { status: replay } :
        { status: "rejected", code: "challenge_transition_not_committed" };
    }
  } catch {
    const replay = await readCommittedResult();
    return replay ? { status: replay } :
      { status: "rejected", code: "challenge_transition_conflict" };
  }
  return { status: completionResult };
}
export async function revokeDataPlaneSource(
  env: DataPlaneRegistryBindings,
  input: { sourceInstanceId: string; operationId: string; reasonCode: string; nowMs: number; actorType?: ActorType; actorUserId?: string | null }
): Promise<{ status: "revoked" | "already_revoked" | "rejected"; code?: string }> {
  const actorType = input.actorType ?? "system";
  const actorUserId = input.actorUserId ?? null;
  if (!isId(input.sourceInstanceId, 16) || !isId(input.operationId) ||
      !isId(input.reasonCode, 1, 96) || !isTimestamp(input.nowMs) ||
      !actorIsValid(actorType, actorUserId)) {
    return { status: "rejected", code: "invalid_input" };
  }
  const source = await env.DB.prepare(`
    SELECT status FROM data_plane_source_instances WHERE source_instance_id = ?
  `).bind(input.sourceInstanceId).first<{ status: string }>();
  if (!source) return { status: "rejected", code: "source_not_found" };
  if (source.status === "revoked") return { status: "already_revoked" };

  const keys = await env.DB.prepare(`
    SELECT key_id, status FROM data_plane_signing_keys
     WHERE source_instance_id = ? AND status != 'revoked'
  `).bind(input.sourceInstanceId).all<{ key_id: string; status: string }>();
  const pendingChallenges = await env.DB.prepare(`
    SELECT challenge_id, issued_at, expires_at FROM data_plane_key_challenges
     WHERE source_instance_id = ? AND result = 'pending'
  `).bind(input.sourceInstanceId).all<{ challenge_id: string; issued_at: number; expires_at: number }>();

  const db = env.DB;
  const statements: D1PreparedStatement[] = [];
  for (const challenge of pendingChallenges.results) {
    if (input.nowMs < challenge.issued_at) return { status: "rejected", code: "clock_before_challenge_issue" };
    const expired = input.nowMs >= challenge.expires_at;
    statements.push(db.prepare(`
      UPDATE data_plane_key_challenges
         SET result = ?, consumed_at = ?
       WHERE challenge_id = ? AND result = 'pending'
    `).bind(expired ? "expired" : "rejected",
      expired ? challenge.expires_at : input.nowMs, challenge.challenge_id));
  }
  for (const key of keys.results) {
    statements.push(db.prepare(`
      UPDATE data_plane_signing_keys
         SET status = 'revoked', revoked_at = ?
       WHERE key_id = ? AND source_instance_id = ? AND status = ?
    `).bind(input.nowMs, key.key_id, input.sourceInstanceId, key.status));
    statements.push(eventStatement(db, {
      sourceInstanceId: input.sourceInstanceId, keyId: key.key_id,
      eventType: "key_revoked", actorType, actorUserId,
      operationId: input.operationId, occurredAt: input.nowMs,
      dedupeKey: `source:${input.sourceInstanceId}:key:${key.key_id}:revoked`,
      metadata: { reasonCode: input.reasonCode }
    }));
  }
  statements.push(db.prepare(`
    UPDATE data_plane_source_instances
       SET status = 'revoked', revoked_at = ?, updated_at = ?, status_reason_code = ?
     WHERE source_instance_id = ? AND status != 'revoked'
  `).bind(input.nowMs, input.nowMs, input.reasonCode, input.sourceInstanceId));
  statements.push(eventStatement(db, {
    sourceInstanceId: input.sourceInstanceId, eventType: "source_revoked",
    actorType, actorUserId, operationId: input.operationId,
    occurredAt: input.nowMs, dedupeKey: `source:${input.sourceInstanceId}:revoked`,
    metadata: { reasonCode: input.reasonCode }
  }));

  try {
    const results = await db.batch(statements);
    if (!batchSucceeded(results)) return { status: "rejected", code: "revocation_not_committed" };
  } catch {
    return { status: "rejected", code: "revocation_conflict" };
  }
  return { status: "revoked" };
}
