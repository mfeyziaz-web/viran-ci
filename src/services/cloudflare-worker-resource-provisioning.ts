import {
  decryptRegisteredCloudflareAccountToken
} from "./cloudflare-account-registration";
import {
  ensureCloudflareWorkerResource,
  type CloudflareWorkerInfrastructureErrorCode
} from "./cloudflare-worker-infrastructure-api";
import type { CloudflareApiFetch } from "./cloudflare-workers-api";
import {
  createWorkerInfrastructureOperation,
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation,
  type WorkerInfrastructureOperation
} from "./worker-infrastructure-operations";
import type { CloudflareAccountTokenKey } from "./cloudflare-account-token-crypto";

export interface CloudflareWorkerResourceProvisioningEnv {
  DB: D1Database;
  tokenKeys: readonly CloudflareAccountTokenKey[];
  fetcher?: CloudflareApiFetch;
}

export interface ProvisionCloudflareWorkerResourceInput {
  workerId: string;
  operationId: string;
  idempotencyKey: string;
  requestFingerprint: string;
  operationMarker: string;
  requestedAt: number;
  reconcileAfterMs?: number;
}

export type CloudflareWorkerResourceProvisioningResult =
  | { status: "provisioned"; operation: WorkerInfrastructureOperation; providerStatus: "created" | "already_managed" | "reconciled" }
  | { status: "already_processed"; operation: WorkerInfrastructureOperation }
  | { status: "in_progress"; operation: WorkerInfrastructureOperation }
  | { status: "outcome_unknown"; operation: WorkerInfrastructureOperation; code: string }
  | { status: "failed"; operation: WorkerInfrastructureOperation | null; code: string }
  | { status: "reconciliation_required"; operation: WorkerInfrastructureOperation | null; code: string };

interface WorkerProvisioningRow {
  id: string;
  accountId: string;
  workerName: string;
  workerStatus: string;
  infrastructureState: string;
  cloudflareWorkerId: string | null;
  cloudflareAccountId: string;
  cloudflareAccountStatus: string;
}

const SAFE_CODE = /^[a-z0-9_.-]{1,128}$/;

function validInput(input: ProvisionCloudflareWorkerResourceInput): boolean {
  return typeof input.workerId === "string" && input.workerId.length > 0 && input.workerId.length <= 128 &&
    typeof input.operationId === "string" && input.operationId.length >= 8 && input.operationId.length <= 128 &&
    typeof input.idempotencyKey === "string" && input.idempotencyKey.length >= 8 && input.idempotencyKey.length <= 128 &&
    typeof input.requestFingerprint === "string" && /^[0-9a-f]{64}$/.test(input.requestFingerprint) &&
    typeof input.operationMarker === "string" && input.operationMarker.length >= 1 && input.operationMarker.length <= 1000 &&
    Number.isSafeInteger(input.requestedAt) && input.requestedAt > 0 &&
    (input.reconcileAfterMs === undefined ||
      (Number.isSafeInteger(input.reconcileAfterMs) && input.reconcileAfterMs >= 1000 && input.reconcileAfterMs <= 24 * 60 * 60 * 1000));
}

function safeProviderCode(code: CloudflareWorkerInfrastructureErrorCode): string {
  const normalized = "cloudflare_" + code;
  return SAFE_CODE.test(normalized) ? normalized : "cloudflare_operation_failed";
}

async function readWorker(
  db: D1Database,
  workerId: string
): Promise<WorkerProvisioningRow | null> {
  return db.prepare(`
    SELECT w.id, w.account_id AS accountId, w.worker_name AS workerName,
           w.status AS workerStatus, w.infrastructure_state AS infrastructureState,
           w.cloudflare_worker_id AS cloudflareWorkerId,
           a.cloudflare_account_id AS cloudflareAccountId,
           a.status AS cloudflareAccountStatus
      FROM workers w
      JOIN cloudflare_accounts a ON a.id = w.account_id
     WHERE w.id = ?
     LIMIT 1
  `).bind(workerId).first<WorkerProvisioningRow>();
}

/**
 * D1-backed resource provisioning coordinator.
 *
 * It records and starts an idempotent operation before contacting Cloudflare.
 * Ambiguous provider outcomes are persisted as outcome_unknown and are never
 * blindly retried. The function only creates the Worker resource record; it
 * does not upload code, create a version, deploy, or enable workers.dev.
 */
export async function provisionCloudflareWorkerResource(
  env: CloudflareWorkerResourceProvisioningEnv,
  input: ProvisionCloudflareWorkerResourceInput
): Promise<CloudflareWorkerResourceProvisioningResult> {
  if (!validInput(input)) return { status: "failed", operation: null, code: "invalid_input" };

  const worker = await readWorker(env.DB, input.workerId);
  if (!worker || worker.cloudflareAccountStatus !== "active") {
    return { status: "failed", operation: null, code: "worker_or_account_unavailable" };
  }

  const created = await createWorkerInfrastructureOperation(env.DB, {
    id: input.operationId,
    workerId: worker.id,
    accountId: worker.accountId,
    operationType: "resource_create",
    idempotencyKey: input.idempotencyKey,
    requestFingerprint: input.requestFingerprint,
    operationMarker: input.operationMarker,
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

  if (worker.workerStatus !== "provisioning" ||
      worker.infrastructureState !== "unmanaged" ||
      worker.cloudflareWorkerId !== null) {
    await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "queued",
      nextState: "cancelled",
      now: input.requestedAt,
      safeErrorCode: "worker_not_ready_for_resource_creation"
    });
    return { status: "failed", operation: await getWorkerInfrastructureOperation(env.DB, input.operationId), code: "worker_not_ready_for_resource_creation" };
  }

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
       SET infrastructure_state = 'resource_pending',
           infrastructure_checked_at = ?,
           updated_at = ?
     WHERE id = ? AND account_id = ?
       AND status = 'provisioning'
       AND infrastructure_state = 'unmanaged'
       AND cloudflare_worker_id IS NULL
  `).bind(input.requestedAt, input.requestedAt, worker.id, worker.accountId).run();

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
    await env.DB.prepare(`
      UPDATE workers SET infrastructure_state = 'failed', infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state = 'resource_pending'
    `).bind(input.requestedAt, input.requestedAt, worker.id, worker.accountId).run();
    await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "running",
      nextState: "failed",
      now: input.requestedAt,
      safeErrorCode: "cloudflare_token_unavailable"
    });
    return {
      status: "failed",
      operation: await getWorkerInfrastructureOperation(env.DB, input.operationId),
      code: "cloudflare_token_unavailable"
    };
  }

  const provider = await ensureCloudflareWorkerResource({
    cloudflareAccountId: worker.cloudflareAccountId,
    apiToken,
    workerName: worker.workerName,
    viranAccountId: worker.accountId
  }, env.fetcher ?? fetch);

  if (!provider.ok) {
    const unknown = provider.code === "creation_outcome_unknown" ||
      provider.code === "cloudflare_api_unavailable";
    const nextState = unknown ? "outcome_unknown" : "failed";
    await env.DB.prepare(`
      UPDATE workers
         SET infrastructure_state = ?, infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state = 'resource_pending'
    `).bind(unknown ? "outcome_unknown" : "failed", input.requestedAt, input.requestedAt, worker.id, worker.accountId).run();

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
    if (transitioned.status !== "updated") {
      return { status: "reconciliation_required", operation, code: transitioned.code };
    }
    if (!operation) {
      return { status: "reconciliation_required", operation: null, code: "operation_not_found" };
    }
    return unknown
      ? { status: "outcome_unknown", operation, code: provider.code }
      : { status: "failed", operation, code: provider.code };
  }

  const persisted = await env.DB.prepare(`
    UPDATE workers
       SET cloudflare_worker_id = ?,
           infrastructure_state = 'resource_ready',
           workers_dev_enabled = ?,
           previews_enabled = ?,
           infrastructure_checked_at = ?,
           updated_at = ?
     WHERE id = ? AND account_id = ?
       AND infrastructure_state = 'resource_pending'
       AND (cloudflare_worker_id IS NULL OR cloudflare_worker_id = ?)
  `).bind(
    provider.value.worker.workerId,
    provider.value.worker.subdomain.enabled ? 1 : 0,
    provider.value.worker.subdomain.previewsEnabled ? 1 : 0,
    input.requestedAt,
    input.requestedAt,
    worker.id,
    worker.accountId,
    provider.value.worker.workerId
  ).run();

  if (persisted.meta.changes !== 1) {
    await env.DB.prepare(`
      UPDATE workers
         SET infrastructure_state = 'outcome_unknown',
             infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state = 'resource_pending'
    `).bind(input.requestedAt, input.requestedAt, worker.id, worker.accountId).run();
    const transitioned = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: input.operationId,
      expectedState: "running",
      nextState: "outcome_unknown",
      now: input.requestedAt,
      nextReconcileAt: input.requestedAt + (input.reconcileAfterMs ?? 60_000),
      safeErrorCode: "worker_identity_persistence_conflict",
      remoteWorkerId: provider.value.worker.workerId
    });
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, input.operationId),
      code: transitioned.status === "updated" ? "worker_identity_persistence_conflict" : transitioned.code
    };
  }

  const completed = await transitionWorkerInfrastructureOperation(env.DB, {
    operationId: input.operationId,
    expectedState: "running",
    nextState: "succeeded",
    now: input.requestedAt,
    remoteWorkerId: provider.value.worker.workerId
  });
  const operation = await getWorkerInfrastructureOperation(env.DB, input.operationId);
  if (completed.status !== "updated") {
    return { status: "reconciliation_required", operation, code: completed.code };
  }
  if (!operation) {
    return { status: "reconciliation_required", operation: null, code: "operation_not_found" };
  }

  return {
    status: "provisioned",
    operation,
    providerStatus: provider.value.status
  };
}
