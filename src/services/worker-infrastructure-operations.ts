export type WorkerInfrastructureOperationType =
  | "resource_create"
  | "version_upload"
  | "deployment_create"
  | "endpoint_enable"
  | "endpoint_disable"
  | "rollback";

export type WorkerInfrastructureOperationState =
  | "queued"
  | "running"
  | "reconciling"
  | "outcome_unknown"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface WorkerInfrastructureOperation {
  id: string;
  workerId: string;
  accountId: string;
  operationType: WorkerInfrastructureOperationType;
  state: WorkerInfrastructureOperationState;
  idempotencyKey: string;
  requestFingerprint: string;
  operationMarker: string | null;
  targetVersionId: string | null;
  remoteWorkerId: string | null;
  remoteVersionId: string | null;
  remoteDeploymentId: string | null;
  attemptCount: number;
  lastErrorCode: string | null;
  startedAt: number | null;
  completedAt: number | null;
  nextReconcileAt: number | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type WorkerInfrastructureOperationError =
  | "invalid_operation_input"
  | "idempotency_conflict"
  | "operation_id_conflict"
  | "operation_not_found"
  | "operation_state_conflict"
  | "remote_identity_conflict";

export type CreateWorkerInfrastructureOperationResult =
  | { status: "created"; operation: WorkerInfrastructureOperation }
  | { status: "existing"; operation: WorkerInfrastructureOperation }
  | { status: "error"; code: WorkerInfrastructureOperationError };

export type TransitionWorkerInfrastructureOperationResult =
  | { status: "updated"; operation: WorkerInfrastructureOperation }
  | { status: "error"; code: WorkerInfrastructureOperationError };

interface OperationRow {
  id: string;
  workerId: string;
  accountId: string;
  operationType: WorkerInfrastructureOperationType;
  state: WorkerInfrastructureOperationState;
  idempotencyKey: string;
  requestFingerprint: string;
  operationMarker: string | null;
  targetVersionId: string | null;
  remoteWorkerId: string | null;
  remoteVersionId: string | null;
  remoteDeploymentId: string | null;
  attemptCount: number;
  lastErrorCode: string | null;
  startedAt: number | null;
  completedAt: number | null;
  nextReconcileAt: number | null;
  lastCheckedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_CODE_PATTERN = /^[a-z0-9_.-]{1,128}$/;
const OPERATION_TYPES = new Set<WorkerInfrastructureOperationType>([
  "resource_create", "version_upload", "deployment_create",
  "endpoint_enable", "endpoint_disable", "rollback"
]);

const SELECT_OPERATION = `
  SELECT id, worker_id AS workerId, account_id AS accountId,
         operation_type AS operationType, state, idempotency_key AS idempotencyKey,
         request_fingerprint AS requestFingerprint, operation_marker AS operationMarker,
         target_version_id AS targetVersionId, remote_worker_id AS remoteWorkerId,
         remote_version_id AS remoteVersionId, remote_deployment_id AS remoteDeploymentId,
         attempt_count AS attemptCount, last_error_code AS lastErrorCode,
         started_at AS startedAt, completed_at AS completedAt,
         next_reconcile_at AS nextReconcileAt, last_checked_at AS lastCheckedAt,
         created_at AS createdAt, updated_at AS updatedAt
    FROM worker_infrastructure_operations
`;

function validCreateInput(input: {
  id: string; workerId: string; accountId: string;
  operationType: WorkerInfrastructureOperationType; idempotencyKey: string;
  requestFingerprint: string; operationMarker?: string | null;
  targetVersionId?: string | null; now: number;
}): boolean {
  return typeof input.id === "string" && input.id.length >= 8 && input.id.length <= 128 &&
    typeof input.workerId === "string" && input.workerId.length > 0 && input.workerId.length <= 128 &&
    typeof input.accountId === "string" && input.accountId.length > 0 && input.accountId.length <= 128 &&
    OPERATION_TYPES.has(input.operationType) &&
    typeof input.idempotencyKey === "string" && input.idempotencyKey.length >= 8 && input.idempotencyKey.length <= 128 &&
    typeof input.requestFingerprint === "string" && FINGERPRINT_PATTERN.test(input.requestFingerprint) &&
    (input.operationMarker == null || (typeof input.operationMarker === "string" && input.operationMarker.length >= 1 && input.operationMarker.length <= 1000)) &&
    (input.targetVersionId == null || (typeof input.targetVersionId === "string" && UUID_PATTERN.test(input.targetVersionId))) &&
    Number.isSafeInteger(input.now) && input.now >= 0;
}

export async function getWorkerInfrastructureOperation(
  db: D1Database,
  operationId: string
): Promise<WorkerInfrastructureOperation | null> {
  if (typeof operationId !== "string" || operationId.length === 0) return null;
  return db.prepare(`${SELECT_OPERATION} WHERE id = ?`)
    .bind(operationId).first<OperationRow>();
}

/**
 * Creates an operation and its first immutable event in one D1 batch.
 * Reusing an idempotency key with the same fingerprint returns the original
 * operation; a different fingerprint is rejected.
 */
export async function createWorkerInfrastructureOperation(
  db: D1Database,
  input: {
    id: string; workerId: string; accountId: string;
    operationType: WorkerInfrastructureOperationType; idempotencyKey: string;
    requestFingerprint: string; operationMarker?: string | null;
    targetVersionId?: string | null; now: number;
  }
): Promise<CreateWorkerInfrastructureOperationResult> {
  if (!validCreateInput(input)) return { status: "error", code: "invalid_operation_input" };

  const existing = await db.prepare(`${SELECT_OPERATION} WHERE worker_id = ? AND idempotency_key = ?`)
    .bind(input.workerId, input.idempotencyKey).first<OperationRow>();
  if (existing) {
    return existing.requestFingerprint === input.requestFingerprint &&
      existing.operationType === input.operationType &&
      existing.accountId === input.accountId
      ? { status: "existing", operation: existing }
      : { status: "error", code: "idempotency_conflict" };
  }

  try {
    await db.batch([
      db.prepare(`
        INSERT INTO worker_infrastructure_operations (
          id, worker_id, account_id, operation_type, state, idempotency_key,
          request_fingerprint, operation_marker, target_version_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)
      `).bind(
        input.id, input.workerId, input.accountId, input.operationType,
        input.idempotencyKey, input.requestFingerprint,
        input.operationMarker ?? null, input.targetVersionId ?? null,
        input.now, input.now
      ),
      db.prepare(`
        INSERT INTO worker_infrastructure_operation_events (
          id, operation_id, sequence_number, event_type, from_state, to_state, created_at
        )
        SELECT ?, id, 1, 'created', NULL, state, ?
          FROM worker_infrastructure_operations
         WHERE id = ? AND state = 'queued'
      `).bind(crypto.randomUUID(), input.now, input.id)
    ]);
  } catch {
    const raced = await db.prepare(`${SELECT_OPERATION} WHERE worker_id = ? AND idempotency_key = ?`)
      .bind(input.workerId, input.idempotencyKey).first<OperationRow>();
    if (raced) {
      return raced.requestFingerprint === input.requestFingerprint &&
        raced.operationType === input.operationType && raced.accountId === input.accountId
        ? { status: "existing", operation: raced }
        : { status: "error", code: "idempotency_conflict" };
    }
    const sameId = await getWorkerInfrastructureOperation(db, input.id);
    return sameId
      ? { status: "error", code: "operation_id_conflict" }
      : { status: "error", code: "operation_state_conflict" };
  }

  const operation = await getWorkerInfrastructureOperation(db, input.id);
  return operation
    ? { status: "created", operation }
    : { status: "error", code: "operation_state_conflict" };
}

/**
 * Performs a compare-and-set state transition and appends its audit event in
 * the same D1 batch. Database triggers remain the final transition authority.
 */
export async function transitionWorkerInfrastructureOperation(
  db: D1Database,
  input: {
    operationId: string;
    expectedState: WorkerInfrastructureOperationState;
    nextState: WorkerInfrastructureOperationState;
    now: number;
    nextReconcileAt?: number | null;
    expectedLastCheckedAt?: number;
    safeErrorCode?: string | null;
    remoteWorkerId?: string | null;
    remoteVersionId?: string | null;
    remoteDeploymentId?: string | null;
  }
): Promise<TransitionWorkerInfrastructureOperationResult> {
  if (typeof input.operationId !== "string" || input.operationId.length === 0 ||
      !Number.isSafeInteger(input.now) || input.now < 0 ||
      (input.nextReconcileAt != null &&
        (!Number.isSafeInteger(input.nextReconcileAt) || input.nextReconcileAt < input.now)) ||
      (input.expectedLastCheckedAt !== undefined &&
        (!Number.isSafeInteger(input.expectedLastCheckedAt) || input.expectedLastCheckedAt < 0)) ||
      (input.safeErrorCode != null && !SAFE_CODE_PATTERN.test(input.safeErrorCode)) ||
      (input.remoteWorkerId != null &&
        (typeof input.remoteWorkerId !== "string" || input.remoteWorkerId.length === 0 || input.remoteWorkerId.length > 128)) ||
      (input.remoteVersionId != null && !UUID_PATTERN.test(input.remoteVersionId)) ||
      (input.remoteDeploymentId != null && !UUID_PATTERN.test(input.remoteDeploymentId))) {
    return { status: "error", code: "invalid_operation_input" };
  }

  const before = await getWorkerInfrastructureOperation(db, input.operationId);
  if (!before) return { status: "error", code: "operation_not_found" };
  if (before.state !== input.expectedState) {
    return { status: "error", code: "operation_state_conflict" };
  }
  if ((input.remoteWorkerId && before.remoteWorkerId && input.remoteWorkerId !== before.remoteWorkerId) ||
      (input.remoteVersionId && before.remoteVersionId && input.remoteVersionId !== before.remoteVersionId) ||
      (input.remoteDeploymentId && before.remoteDeploymentId && input.remoteDeploymentId !== before.remoteDeploymentId)) {
    return { status: "error", code: "remote_identity_conflict" };
  }

  const hasRemoteObservation = Boolean(
    input.remoteWorkerId || input.remoteVersionId || input.remoteDeploymentId
  );
  const eventType = input.safeErrorCode
    ? "error_recorded"
    : (input.nextState === "succeeded" &&
        (input.expectedState === "reconciling" || input.expectedState === "outcome_unknown"))
      ? "reconciled"
      : hasRemoteObservation
        ? "remote_observed"
        : "state_changed";
  const terminal = input.nextState === "succeeded" ||
    input.nextState === "failed" || input.nextState === "cancelled";
  const nextReconcileAt = input.nextState === "reconciling" ||
    input.nextState === "outcome_unknown" ? input.nextReconcileAt ?? input.now : null;

  let updateChanges = 0;
  let eventChanges = 0;
  try {
    const results = await db.batch([
    db.prepare(`
      UPDATE worker_infrastructure_operations
         SET state = ?,
             started_at = CASE WHEN started_at IS NULL AND ? = 'running' THEN ? ELSE started_at END,
             completed_at = CASE WHEN ? = 1 THEN ? ELSE NULL END,
             attempt_count = attempt_count + CASE WHEN ? = 'running' THEN 1 ELSE 0 END,
             next_reconcile_at = ?,
             last_checked_at = ?,
             last_error_code = ?,
             remote_worker_id = COALESCE(remote_worker_id, ?),
             remote_version_id = COALESCE(remote_version_id, ?),
             remote_deployment_id = COALESCE(remote_deployment_id, ?),
             updated_at = ?
       WHERE id = ? AND state = ?
         AND (? IS NULL OR last_checked_at = ?)
         AND (remote_worker_id IS NULL OR remote_worker_id = ?)
         AND (remote_version_id IS NULL OR remote_version_id = ?)
         AND (remote_deployment_id IS NULL OR remote_deployment_id = ?)
    `).bind(
      input.nextState, input.nextState, input.now, terminal ? 1 : 0, input.now,
      input.nextState, nextReconcileAt, input.now, input.safeErrorCode ?? null,
      input.remoteWorkerId ?? null, input.remoteVersionId ?? null,
      input.remoteDeploymentId ?? null, input.now, input.operationId,
      input.expectedState, input.expectedLastCheckedAt ?? null,
      input.expectedLastCheckedAt ?? null, input.remoteWorkerId ?? before.remoteWorkerId,
      input.remoteVersionId ?? before.remoteVersionId,
      input.remoteDeploymentId ?? before.remoteDeploymentId
    ),
    db.prepare(`
      INSERT INTO worker_infrastructure_operation_events (
        id, operation_id, sequence_number, event_type, from_state, to_state,
        remote_worker_id, remote_version_id, remote_deployment_id,
        safe_error_code, created_at
      )
      SELECT ?, op.id,
             (SELECT COALESCE(MAX(sequence_number), 0) + 1
                FROM worker_infrastructure_operation_events
               WHERE operation_id = op.id),
             ?, ?, op.state, ?, ?, ?, ?, ?
        FROM worker_infrastructure_operations op
       WHERE op.id = ? AND op.state = ?
         AND (SELECT previous.to_state
                FROM worker_infrastructure_operation_events previous
               WHERE previous.operation_id = op.id
               ORDER BY previous.sequence_number DESC
               LIMIT 1) = ?
    `).bind(
      crypto.randomUUID(), eventType, input.expectedState,
      input.remoteWorkerId ?? null, input.remoteVersionId ?? null,
      input.remoteDeploymentId ?? null, input.safeErrorCode ?? null,
      input.now, input.operationId, input.nextState, input.expectedState
    )
    ]);
    updateChanges = results[0].meta.changes;
    eventChanges = results[1].meta.changes;
  } catch {
    return { status: "error", code: "operation_state_conflict" };
  }

  if (updateChanges !== 1 || eventChanges !== 1) {
    return { status: "error", code: "operation_state_conflict" };
  }
  const operation = await getWorkerInfrastructureOperation(db, input.operationId);
  return operation
    ? { status: "updated", operation }
    : { status: "error", code: "operation_not_found" };
}
