import {
  decryptRegisteredCloudflareAccountToken
} from "./cloudflare-account-registration";
import {
  createCloudflareWorkerVersion,
  fingerprintCloudflareWorkerVersionModules,
  type CloudflareWorkerVersionErrorCode,
  type CloudflareWorkerVersionModule
} from "./cloudflare-worker-version-api";
import type { CloudflareApiFetch } from "./cloudflare-workers-api";
import {
  createWorkerInfrastructureOperation,
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation,
  type WorkerInfrastructureOperation
} from "./worker-infrastructure-operations";
import type { CloudflareAccountTokenKey } from "./cloudflare-account-token-crypto";

export interface CloudflareWorkerVersionUploadEnv {
  DB: D1Database;
  tokenKeys: readonly CloudflareAccountTokenKey[];
  fetcher?: CloudflareApiFetch;
}

export interface UploadCloudflareWorkerVersionInput {
  workerId: string;
  operationId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  operationTag: string;
  mainModule: string;
  modules: CloudflareWorkerVersionModule[];
  requestedAt: number;
  reconcileAfterMs?: number;
}

export type CloudflareWorkerVersionUploadResult =
  | {
      status: "uploaded";
      operation: WorkerInfrastructureOperation;
      providerStatus: "created" | "already_uploaded" | "reconciled";
    }
  | { status: "already_processed"; operation: WorkerInfrastructureOperation }
  | { status: "in_progress"; operation: WorkerInfrastructureOperation }
  | { status: "outcome_unknown"; operation: WorkerInfrastructureOperation; code: string }
  | { status: "failed"; operation: WorkerInfrastructureOperation | null; code: string }
  | { status: "reconciliation_required"; operation: WorkerInfrastructureOperation | null; code: string };

interface WorkerVersionUploadRow {
  id: string;
  accountId: string;
  workerName: string;
  workerStatus: string;
  infrastructureState: string;
  cloudflareWorkerId: string | null;
  latestUploadedVersionId: string | null;
  cloudflareAccountId: string;
  cloudflareAccountStatus: string;
}

const SAFE_CODE = /^[a-z0-9_.-]{1,128}$/;
const OPERATION_TAG = /^[A-Za-z0-9._:-]{1,100}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const READY_STATES = new Set(["resource_ready", "version_ready", "deployed"]);

function validInput(input: UploadCloudflareWorkerVersionInput): boolean {
  return typeof input.workerId === "string" && input.workerId.length > 0 && input.workerId.length <= 128 &&
    typeof input.operationId === "string" && input.operationId.length >= 8 && input.operationId.length <= 128 &&
    typeof input.idempotencyKey === "string" && input.idempotencyKey.length >= 8 && input.idempotencyKey.length <= 128 &&
    typeof input.requestFingerprint === "string" && FINGERPRINT.test(input.requestFingerprint) &&
    typeof input.operationTag === "string" && OPERATION_TAG.test(input.operationTag) &&
    typeof input.mainModule === "string" && input.mainModule.length > 0 && input.mainModule.length <= 256 &&
    Array.isArray(input.modules) && input.modules.length > 0 && input.modules.length <= 100 &&
    Number.isSafeInteger(input.requestedAt) && input.requestedAt > 0 &&
    (input.reconcileAfterMs === undefined ||
      (Number.isSafeInteger(input.reconcileAfterMs) && input.reconcileAfterMs >= 1000 &&
       input.reconcileAfterMs <= 24 * 60 * 60 * 1000));
}

function safeProviderCode(code: CloudflareWorkerVersionErrorCode): string {
  const normalized = "cloudflare_" + code;
  return SAFE_CODE.test(normalized) ? normalized : "cloudflare_version_upload_failed";
}

async function readWorker(db: D1Database, workerId: string): Promise<WorkerVersionUploadRow | null> {
  return db.prepare(`
    SELECT w.id, w.account_id AS accountId, w.worker_name AS workerName,
           w.status AS workerStatus, w.infrastructure_state AS infrastructureState,
           w.cloudflare_worker_id AS cloudflareWorkerId,
           w.latest_uploaded_version_id AS latestUploadedVersionId,
           a.cloudflare_account_id AS cloudflareAccountId,
           a.status AS cloudflareAccountStatus
      FROM workers w
      JOIN cloudflare_accounts a ON a.id = w.account_id
     WHERE w.id = ?
     LIMIT 1
  `).bind(workerId).first<WorkerVersionUploadRow>();
}

async function restoreWorkerState(
  db: D1Database,
  worker: WorkerVersionUploadRow,
  previousState: string,
  now: number
): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE workers
       SET infrastructure_state = ?, infrastructure_checked_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ? AND infrastructure_state = 'version_pending'
  `).bind(previousState, now, now, worker.id, worker.accountId).run();
  return result.meta.changes === 1;
}

/**
 * Uploads a new Cloudflare Worker Version under a D1-backed, idempotent
 * infrastructure operation. The provider API is always called with
 * deploy=false. Ambiguous outcomes hold the per-Worker operation lock for
 * later read-only reconciliation; this function never retries them blindly.
 */
export async function uploadCloudflareWorkerVersion(
  env: CloudflareWorkerVersionUploadEnv,
  input: UploadCloudflareWorkerVersionInput
): Promise<CloudflareWorkerVersionUploadResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { status: "failed", operation: null, code: "invalid_input" };
  }
  if (!validInput(input)) return { status: "failed", operation: null, code: "invalid_input" };
  const contentFingerprint = await fingerprintCloudflareWorkerVersionModules(input.mainModule, input.modules);
  if (contentFingerprint !== input.requestFingerprint) {
    return { status: "failed", operation: null, code: "request_fingerprint_mismatch" };
  }

  const worker = await readWorker(env.DB, input.workerId);
  if (!worker) return { status: "failed", operation: null, code: "worker_not_found" };

  const created = await createWorkerInfrastructureOperation(env.DB, {
    id: input.operationId,
    workerId: worker.id,
    accountId: worker.accountId,
    operationType: "version_upload",
    idempotencyKey: input.idempotencyKey,
    requestFingerprint: input.requestFingerprint,
    operationMarker: input.operationTag,
    now: input.requestedAt
  });
  if (created.status === "error") {
    return { status: "failed", operation: null, code: created.code };
  }
  if (created.status === "existing") {
    const operation = created.operation;
    if (operation.state === "succeeded" || operation.state === "failed" || operation.state === "cancelled") {
      return { status: "already_processed", operation };
    }
    return { status: "in_progress", operation };
  }

  if (worker.cloudflareAccountStatus !== "active" ||
      !worker.cloudflareWorkerId || !READY_STATES.has(worker.infrastructureState) ||
      !["provisioning", "active"].includes(worker.workerStatus)) {
    await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "queued",
      nextState: "cancelled",
      now: input.requestedAt,
      safeErrorCode: "worker_not_ready_for_version_upload"
    });
    return {
      status: "failed",
      operation: await getWorkerInfrastructureOperation(env.DB, input.operationId),
      code: "worker_not_ready_for_version_upload"
    };
  }

  const previousState = worker.infrastructureState;

  const started = await transitionWorkerInfrastructureOperation(env.DB, {
    operationId: input.operationId,
    expectedState: "queued",
    nextState: "running",
    now: input.requestedAt
  });
  if (started.status !== "updated") {
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, input.operationId),
      code: started.code
    };
  }

  const pending = await env.DB.prepare(`
    UPDATE workers
       SET infrastructure_state = 'version_pending',
           infrastructure_checked_at = ?, updated_at = ?
     WHERE id = ? AND account_id = ?
       AND infrastructure_state = ?
       AND cloudflare_worker_id = ?
       AND status IN ('provisioning','active')
  `).bind(
    input.requestedAt, input.requestedAt, worker.id, worker.accountId,
    previousState, worker.cloudflareWorkerId
  ).run();

  if (pending.meta.changes !== 1) {
    await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "running",
      nextState: "failed",
      now: input.requestedAt,
      safeErrorCode: "worker_state_conflict"
    });
    return {
      status: "failed",
      operation: await getWorkerInfrastructureOperation(env.DB, input.operationId),
      code: "worker_state_conflict"
    };
  }

  const apiToken = await decryptRegisteredCloudflareAccountToken({
    DB: env.DB,
    tokenKeys: env.tokenKeys
  }, worker.accountId);

  if (!apiToken) {
    const restored = await restoreWorkerState(env.DB, worker, previousState, input.requestedAt);
    const transitioned = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "running",
      nextState: "failed",
      now: input.requestedAt,
      safeErrorCode: "cloudflare_token_unavailable"
    });
    const operation = await getWorkerInfrastructureOperation(env.DB, input.operationId);
    if (!restored || transitioned.status !== "updated") {
      return { status: "reconciliation_required", operation, code: "cloudflare_token_unavailable" };
    }
    return { status: "failed", operation, code: "cloudflare_token_unavailable" };
  }

  const provider = await createCloudflareWorkerVersion({
    cloudflareAccountId: worker.cloudflareAccountId,
    apiToken,
    workerName: worker.workerName,
    workerId: worker.cloudflareWorkerId,
    viranAccountId: worker.accountId,
    operationTag: input.operationTag,
    mainModule: input.mainModule,
    modules: input.modules
  }, env.fetcher ?? fetch);

  if (!provider.ok) {
    const unknown = provider.code === "version_outcome_unknown";
    const nextState = unknown ? "outcome_unknown" : "failed";
    const restored = unknown
      ? (await env.DB.prepare(`
          UPDATE workers
             SET infrastructure_state = 'outcome_unknown',
                 infrastructure_checked_at = ?, updated_at = ?
           WHERE id = ? AND account_id = ? AND infrastructure_state = 'version_pending'
        `).bind(input.requestedAt, input.requestedAt, worker.id, worker.accountId).run()).meta.changes === 1
      : await restoreWorkerState(env.DB, worker, previousState, input.requestedAt);

    const transitioned = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "running",
      nextState,
      now: input.requestedAt,
      nextReconcileAt: unknown
        ? input.requestedAt + (input.reconcileAfterMs ?? 60_000)
        : null,
      safeErrorCode: safeProviderCode(provider.code)
    });
    const operation = await getWorkerInfrastructureOperation(env.DB, input.operationId);
    if (!restored || transitioned.status !== "updated" || !operation) {
      return { status: "reconciliation_required", operation, code: "version_upload_state_persistence_conflict" };
    }
    return unknown
      ? { status: "outcome_unknown", operation, code: provider.code }
      : { status: "failed", operation, code: provider.code };
  }

  const persisted = await env.DB.prepare(`
    UPDATE workers
       SET latest_uploaded_version_id = ?,
           infrastructure_state = 'version_ready',
           infrastructure_checked_at = ?,
           updated_at = ?
     WHERE id = ? AND account_id = ?
       AND infrastructure_state = 'version_pending'
       AND cloudflare_worker_id = ?
  `).bind(
    provider.value.version.id, input.requestedAt, input.requestedAt,
    worker.id, worker.accountId, worker.cloudflareWorkerId
  ).run();

  if (persisted.meta.changes !== 1) {
    await env.DB.prepare(`
      UPDATE workers
         SET infrastructure_state = 'outcome_unknown',
             infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state = 'version_pending'
    `).bind(input.requestedAt, input.requestedAt, worker.id, worker.accountId).run();
    const transitioned = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "running",
      nextState: "outcome_unknown",
      now: input.requestedAt,
      nextReconcileAt: input.requestedAt + (input.reconcileAfterMs ?? 60_000),
      safeErrorCode: "version_identity_persistence_conflict",
      remoteVersionId: provider.value.version.id
    });
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, input.operationId),
      code: transitioned.status === "updated" ? "version_identity_persistence_conflict" : transitioned.code
    };
  }

  const completed = await transitionWorkerInfrastructureOperation(env.DB, {
    operationId: input.operationId,
    expectedState: "running",
    nextState: "succeeded",
    now: input.requestedAt,
    remoteVersionId: provider.value.version.id
  });
  const operation = await getWorkerInfrastructureOperation(env.DB, input.operationId);
  if (completed.status !== "updated" || !operation) {
    await env.DB.prepare(`
      UPDATE workers
         SET infrastructure_state = 'outcome_unknown',
             infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state = 'version_ready'
    `).bind(input.requestedAt, input.requestedAt, worker.id, worker.accountId).run();
    return {
      status: "reconciliation_required",
      operation,
      code: completed.status === "updated" ? "operation_not_found" : completed.code
    };
  }

  return {
    status: "uploaded",
    operation,
    providerStatus: provider.value.status
  };
}
