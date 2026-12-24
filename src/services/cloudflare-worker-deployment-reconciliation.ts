import { decryptRegisteredCloudflareAccountToken } from "./cloudflare-account-registration";
import { reconcileCloudflareWorkerDeployment } from "./cloudflare-worker-deployment-api";
import type { CloudflareApiFetch } from "./cloudflare-workers-api";
import {
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation,
  type WorkerInfrastructureOperation
} from "./worker-infrastructure-operations";
import type { CloudflareAccountTokenKey } from "./cloudflare-account-token-crypto";

export interface CloudflareWorkerDeploymentReconciliationEnv {
  DB: D1Database;
  tokenKeys: readonly CloudflareAccountTokenKey[];
  fetcher?: CloudflareApiFetch;
}

export interface ReconcileCloudflareWorkerDeploymentInput {
  operationId: string;
  checkedAt: number;
  retryAfterMs?: number;
  staleRunningAfterMs?: number;
}

export type CloudflareWorkerDeploymentReconciliationResult =
  | { status: "reconciled"; operation: WorkerInfrastructureOperation; deploymentId: string; versionId: string }
  | { status: "not_found"; operation: WorkerInfrastructureOperation; nextReconcileAt: number }
  | { status: "deferred"; operation: WorkerInfrastructureOperation; code: string; nextReconcileAt: number }
  | { status: "already_processed"; operation: WorkerInfrastructureOperation }
  | { status: "in_progress"; operation: WorkerInfrastructureOperation }
  | { status: "failed"; operation: WorkerInfrastructureOperation | null; code: string }
  | { status: "reconciliation_required"; operation: WorkerInfrastructureOperation | null; code: string };

interface ReconciliationRow {
  id: string;
  accountId: string;
  workerName: string;
  workerStatus: string;
  infrastructureState: string;
  cloudflareWorkerId: string | null;
  latestUploadedVersionId: string | null;
  activeVersionId: string | null;
  activeDeploymentId: string | null;
  cloudflareAccountId: string;
  cloudflareAccountStatus: string;
}

async function readWorker(db: D1Database, workerId: string, accountId: string) {
  return db.prepare(`
    SELECT w.id, w.account_id AS accountId, w.worker_name AS workerName,
           w.status AS workerStatus, w.infrastructure_state AS infrastructureState,
           w.cloudflare_worker_id AS cloudflareWorkerId,
           w.latest_uploaded_version_id AS latestUploadedVersionId,
           w.active_version_id AS activeVersionId,
           w.active_deployment_id AS activeDeploymentId,
           a.cloudflare_account_id AS cloudflareAccountId,
           a.status AS cloudflareAccountStatus
      FROM workers w JOIN cloudflare_accounts a ON a.id = w.account_id
     WHERE w.id = ? AND w.account_id = ? LIMIT 1
  `).bind(workerId, accountId).first<ReconciliationRow>();
}

/** Read-only recovery for ambiguous deployment_create operations. */
export async function reconcileCloudflareWorkerDeploymentOperation(
  env: CloudflareWorkerDeploymentReconciliationEnv,
  input: ReconcileCloudflareWorkerDeploymentInput
): Promise<CloudflareWorkerDeploymentReconciliationResult> {
  if (typeof input.operationId !== "string" || input.operationId.length < 8 ||
      input.operationId.length > 128 || !Number.isSafeInteger(input.checkedAt) ||
      input.checkedAt <= 0 ||
      (input.retryAfterMs !== undefined &&
       (!Number.isSafeInteger(input.retryAfterMs) || input.retryAfterMs < 1000 ||
        input.retryAfterMs > 24 * 60 * 60 * 1000)) ||
      (input.staleRunningAfterMs !== undefined &&
       (!Number.isSafeInteger(input.staleRunningAfterMs) || input.staleRunningAfterMs < 60_000 ||
        input.staleRunningAfterMs > 24 * 60 * 60 * 1000))) {
    return { status: "failed", operation: null, code: "invalid_input" };
  }

  let operation = await getWorkerInfrastructureOperation(env.DB, input.operationId);
  if (!operation) return { status: "failed", operation: null, code: "operation_not_found" };
  if (operation.operationType !== "deployment_create") {
    return { status: "failed", operation, code: "operation_type_mismatch" };
  }
  if (operation.state === "succeeded" || operation.state === "failed" ||
      operation.state === "cancelled") {
    return { status: "already_processed", operation };
  }

  const staleRunningAfterMs = input.staleRunningAfterMs ?? 5 * 60 * 1000;
  let leaseAt: number | null;
  if (operation.state === "running") {
    if (operation.startedAt === null ||
        input.checkedAt - operation.startedAt < staleRunningAfterMs) {
      return { status: "in_progress", operation };
    }
    const claimed = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "running",
      nextState: "reconciling",
      now: input.checkedAt
    });
    if (claimed.status !== "updated") {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: claimed.code
      };
    }
    operation = claimed.operation;
    leaseAt = operation.lastCheckedAt;
  } else if (operation.state === "outcome_unknown") {
    leaseAt = input.checkedAt;
    const started = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "outcome_unknown",
      nextState: "reconciling",
      now: input.checkedAt
    });
    if (started.status !== "updated") {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: started.code
      };
    }
  } else if (operation.state === "reconciling") {
    leaseAt = operation.lastCheckedAt;
  } else {
    return { status: "in_progress", operation };
  }
  if (leaseAt === null) {
    return { status: "reconciliation_required", operation, code: "reconciliation_lease_missing" };
  }

  let worker = await readWorker(env.DB, operation.workerId, operation.accountId);
  if (worker?.infrastructureState === "deployment_pending") {
    await env.DB.prepare(`
      UPDATE workers
         SET infrastructure_state = 'outcome_unknown',
             infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state = 'deployment_pending'
         AND EXISTS (
           SELECT 1 FROM worker_infrastructure_operations op
            WHERE op.id = ? AND op.state = 'reconciling'
              AND op.last_checked_at = ?
         )
    `).bind(
      input.checkedAt, input.checkedAt, worker.id, worker.accountId,
      operation.id, leaseAt
    ).run();
    worker = await readWorker(env.DB, operation.workerId, operation.accountId);
  }

  const defer = async (code: string, safeErrorCode: string) => {
    const nextReconcileAt = input.checkedAt + (input.retryAfterMs ?? 60_000);
    const changed = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "reconciling",
      expectedLastCheckedAt: leaseAt,
      nextState: "outcome_unknown",
      now: input.checkedAt,
      nextReconcileAt,
      safeErrorCode
    });
    const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
    if (changed.status !== "updated" || !current) {
      return {
        status: "reconciliation_required" as const,
        operation: current,
        code: changed.status === "updated" ? "operation_not_found" : changed.code
      };
    }
    return {
      status: "deferred" as const,
      operation: current,
      code,
      nextReconcileAt: current.nextReconcileAt ?? nextReconcileAt
    };
  };

  if (!worker || worker.cloudflareAccountStatus !== "active" || !worker.cloudflareWorkerId) {
    return defer("cloudflare_account_or_worker_unavailable", "cloudflare_account_or_worker_unavailable");
  }
  if (worker.workerStatus !== "provisioning" && worker.workerStatus !== "active") {
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
      code: "worker_status_conflict"
    };
  }
  const alreadyPersisted = worker.infrastructureState === "deployed" &&
    worker.activeVersionId === operation.targetVersionId &&
    worker.activeDeploymentId !== null;
  if (!alreadyPersisted && worker.infrastructureState !== "outcome_unknown" &&
      worker.infrastructureState !== "version_ready") {
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
      code: "worker_state_conflict"
    };
  }
  if (!operation.targetVersionId || !operation.operationMarker ||
      !/^[A-Za-z0-9._:-]{1,100}$/.test(operation.operationMarker)) {
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
      code: "deployment_operation_identity_invalid"
    };
  }
  if (worker.latestUploadedVersionId !== operation.targetVersionId) {
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
      code: "target_version_mismatch"
    };
  }

  const apiToken = await decryptRegisteredCloudflareAccountToken({
    DB: env.DB, tokenKeys: env.tokenKeys
  }, worker.accountId);
  if (!apiToken) return defer("cloudflare_token_unavailable", "cloudflare_token_unavailable");

  const provider = await reconcileCloudflareWorkerDeployment({
    cloudflareAccountId: worker.cloudflareAccountId, apiToken,
    workerName: worker.workerName, workerId: worker.cloudflareWorkerId,
    viranAccountId: worker.accountId, versionId: operation.targetVersionId,
    operationTag: operation.operationMarker
  }, env.fetcher ?? fetch);

  if (!provider.ok) return defer(provider.code, "cloudflare_" + provider.code);
  if (provider.value.status === "not_found") {
    const deferred = await defer("cloudflare_deployment_not_observed", "cloudflare_deployment_not_observed");
    return deferred.status === "deferred"
      ? { ...deferred, status: "not_found" as const } : deferred;
  }

  const deployment = provider.value.deployment;
  if ((operation.remoteDeploymentId && operation.remoteDeploymentId !== deployment.id) ||
      (operation.remoteVersionId && operation.remoteVersionId !== operation.targetVersionId) ||
      (worker.activeDeploymentId && worker.activeDeploymentId !== deployment.id) ||
      (worker.activeVersionId && worker.activeVersionId !== operation.targetVersionId)) {
    return {
      status: "reconciliation_required",
      operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
      code: "remote_deployment_identity_conflict"
    };
  }

  if (!alreadyPersisted) {
    const persisted = await env.DB.prepare(`
      UPDATE workers SET active_version_id = ?, active_deployment_id = ?,
             infrastructure_state = 'deployed',
             infrastructure_checked_at = ?, updated_at = ?
       WHERE id = ? AND account_id = ? AND infrastructure_state IN ('outcome_unknown', 'version_ready')
         AND cloudflare_worker_id = ? AND latest_uploaded_version_id = ?
         AND (active_version_id IS NULL OR active_version_id = ?)
         AND (active_deployment_id IS NULL OR active_deployment_id = ?)
         AND EXISTS (
           SELECT 1 FROM worker_infrastructure_operations op
            WHERE op.id = ? AND op.state = 'reconciling'
              AND op.last_checked_at = ?
         )
    `).bind(
      operation.targetVersionId, deployment.id, input.checkedAt, input.checkedAt,
      worker.id, worker.accountId, worker.cloudflareWorkerId,
      operation.targetVersionId, operation.targetVersionId, deployment.id,
      operation.id, leaseAt
    ).run();
    if (persisted.meta.changes !== 1) {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: "deployment_identity_persistence_conflict"
      };
    }
  }

  const completed = await transitionWorkerInfrastructureOperation(env.DB, {
    operationId: operation.id, expectedState: "reconciling",
    expectedLastCheckedAt: leaseAt,
    nextState: "succeeded", now: input.checkedAt,
    remoteVersionId: operation.targetVersionId,
    remoteDeploymentId: deployment.id
  });
  const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
  if (completed.status !== "updated" || !current) {
    return {
      status: "reconciliation_required", operation: current,
      code: completed.status === "updated" ? "operation_not_found" : completed.code
    };
  }
  return {
    status: "reconciled", operation: current,
    deploymentId: deployment.id, versionId: operation.targetVersionId
  };
}
