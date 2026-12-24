import {
  decryptRegisteredCloudflareAccountToken
} from "./cloudflare-account-registration";
import {
  reconcileCloudflareWorkerResource,
  type CloudflareWorkerInfrastructureErrorCode
} from "./cloudflare-worker-infrastructure-api";
import type { CloudflareApiFetch } from "./cloudflare-workers-api";
import {
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation,
  type WorkerInfrastructureOperation
} from "./worker-infrastructure-operations";
import type { CloudflareAccountTokenKey } from "./cloudflare-account-token-crypto";

export interface CloudflareWorkerResourceReconciliationEnv {
  DB: D1Database;
  tokenKeys: readonly CloudflareAccountTokenKey[];
  fetcher?: CloudflareApiFetch;
}

export interface ReconcileCloudflareWorkerResourceInput {
  operationId: string;
  checkedAt: number;
  retryAfterMs?: number;
  /** Minimum age before a crashed/stranded running operation may be reconciled. */
  staleRunningAfterMs?: number;
}

export type CloudflareWorkerResourceReconciliationResult =
  | { status: "reconciled"; operation: WorkerInfrastructureOperation; providerStatus: "found" }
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
  infrastructureState: string;
  cloudflareWorkerId: string | null;
  cloudflareAccountId: string;
  cloudflareAccountStatus: string;
}

const SAFE_CODE = /^[a-z0-9_.-]{1,128}$/;

function safeProviderCode(code: CloudflareWorkerInfrastructureErrorCode): string {
  const normalized = "cloudflare_" + code;
  return SAFE_CODE.test(normalized) ? normalized : "cloudflare_reconciliation_failed";
}

async function markWorkerOutcomeUnknown(
  db: D1Database,
  worker: ReconciliationRow,
  operationId: string,
  checkedAt: number,
  leaseAt: number
): Promise<boolean> {
  if (worker.infrastructureState === "resource_ready" && worker.cloudflareWorkerId !== null) {
    return true;
  }
  const result = await db.prepare(`
    UPDATE workers
       SET infrastructure_state = 'outcome_unknown',
           infrastructure_checked_at = ?,
           updated_at = ?
     WHERE id = ? AND account_id = ?
       AND infrastructure_state IN ('unmanaged','resource_pending','outcome_unknown')
       AND EXISTS (
         SELECT 1 FROM worker_infrastructure_operations op
          WHERE op.id = ? AND op.state = 'reconciling'
            AND op.last_checked_at = ?
       )
  `).bind(checkedAt, checkedAt, worker.id, worker.accountId, operationId, leaseAt).run();
  return result.meta.changes === 1;
}

async function readWorkerForOperation(
  db: D1Database,
  workerId: string,
  accountId: string
): Promise<ReconciliationRow | null> {
  return db.prepare(`
    SELECT w.id, w.account_id AS accountId, w.worker_name AS workerName,
           w.infrastructure_state AS infrastructureState,
           w.cloudflare_worker_id AS cloudflareWorkerId,
           a.cloudflare_account_id AS cloudflareAccountId,
           a.status AS cloudflareAccountStatus
      FROM workers w
      JOIN cloudflare_accounts a ON a.id = w.account_id
     WHERE w.id = ? AND w.account_id = ?
     LIMIT 1
  `).bind(workerId, accountId).first<ReconciliationRow>();
}

/**
 * Read-only recovery for an ambiguous resource_create operation.
 * It never repeats the provider POST. A missing resource remains locked as
 * outcome_unknown and is checked again after a delay.
 */
export async function reconcileCloudflareWorkerResourceOperation(
  env: CloudflareWorkerResourceReconciliationEnv,
  input: ReconcileCloudflareWorkerResourceInput
): Promise<CloudflareWorkerResourceReconciliationResult> {
  if (typeof input.operationId !== "string" || input.operationId.length < 8 ||
      input.operationId.length > 128 ||
      !Number.isSafeInteger(input.checkedAt) || input.checkedAt <= 0 ||
      (input.retryAfterMs !== undefined &&
        (!Number.isSafeInteger(input.retryAfterMs) ||
          input.retryAfterMs < 1000 || input.retryAfterMs > 24 * 60 * 60 * 1000)) ||
      (input.staleRunningAfterMs !== undefined &&
        (!Number.isSafeInteger(input.staleRunningAfterMs) ||
          input.staleRunningAfterMs < 60_000 || input.staleRunningAfterMs > 24 * 60 * 60 * 1000))) {
    return { status: "failed", operation: null, code: "invalid_input" };
  }

  const operation = await getWorkerInfrastructureOperation(env.DB, input.operationId);
  if (!operation) return { status: "failed", operation: null, code: "operation_not_found" };
  if (operation.operationType !== "resource_create") {
    return { status: "failed", operation, code: "operation_type_mismatch" };
  }
  if (operation.state === "succeeded" || operation.state === "failed" ||
      operation.state === "cancelled") {
    return { status: "already_processed", operation };
  }
  let leaseAt: number | null;
  if (operation.state === "reconciling") {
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
  } else if (operation.state === "running") {
    const staleAfterMs = input.staleRunningAfterMs ?? 5 * 60 * 1000;
    if (operation.startedAt === null || input.checkedAt - operation.startedAt < staleAfterMs) {
      return { status: "in_progress", operation };
    }
    const started = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "running",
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
    leaseAt = input.checkedAt;
  } else {
    return { status: "in_progress", operation };
  }
  if (leaseAt === null) {
    return { status: "reconciliation_required", operation, code: "reconciliation_lease_missing" };
  }

  const worker = await readWorkerForOperation(env.DB, operation.workerId, operation.accountId);
  if (!worker || worker.cloudflareAccountStatus !== "active") {
    const deferred = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "reconciling",
      expectedLastCheckedAt: leaseAt,
      nextState: "outcome_unknown",
      now: input.checkedAt,
      nextReconcileAt: input.checkedAt + (input.retryAfterMs ?? 60_000),
      safeErrorCode: "cloudflare_account_unavailable"
    });
    const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
    if (deferred.status === "error") {
      return { status: "reconciliation_required", operation: current, code: deferred.code };
    }
    if (!current) {
      return { status: "reconciliation_required", operation: null, code: "operation_not_found" };
    }
    return {
      status: "deferred",
      operation: current,
      code: "cloudflare_account_unavailable",
      nextReconcileAt: current.nextReconcileAt ?? input.checkedAt + 60_000
    };
  }

  const apiToken = await decryptRegisteredCloudflareAccountToken({
    DB: env.DB,
    tokenKeys: env.tokenKeys
  }, worker.accountId);

  if (!apiToken) {
    const deferred = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "reconciling",
      expectedLastCheckedAt: leaseAt,
      nextState: "outcome_unknown",
      now: input.checkedAt,
      nextReconcileAt: input.checkedAt + (input.retryAfterMs ?? 60_000),
      safeErrorCode: "cloudflare_token_unavailable"
    });
    const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
    if (deferred.status === "error") {
      return { status: "reconciliation_required", operation: current, code: deferred.code };
    }
    if (!current) {
      return { status: "reconciliation_required", operation: null, code: "operation_not_found" };
    }
    return {
      status: "deferred",
      operation: current,
      code: "cloudflare_token_unavailable",
      nextReconcileAt: current.nextReconcileAt ?? input.checkedAt + 60_000
    };
  }

  const provider = await reconcileCloudflareWorkerResource({
    cloudflareAccountId: worker.cloudflareAccountId,
    apiToken,
    workerName: worker.workerName,
    viranAccountId: worker.accountId
  }, env.fetcher ?? fetch);

  if (!provider.ok) {
    if (!await markWorkerOutcomeUnknown(env.DB, worker, operation.id, input.checkedAt, leaseAt)) {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: "worker_state_persistence_conflict"
      };
    }
    const deferred = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "reconciling",
      expectedLastCheckedAt: leaseAt,
      nextState: "outcome_unknown",
      now: input.checkedAt,
      nextReconcileAt: input.checkedAt + (input.retryAfterMs ?? 60_000),
      safeErrorCode: safeProviderCode(provider.code)
    });
    const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
    if (deferred.status === "error") {
      return { status: "reconciliation_required", operation: current, code: deferred.code };
    }
    if (!current) {
      return { status: "reconciliation_required", operation: null, code: "operation_not_found" };
    }
    return {
      status: "deferred",
      operation: current,
      code: provider.code,
      nextReconcileAt: current.nextReconcileAt ?? input.checkedAt + 60_000
    };
  }

  if (provider.value.status === "not_found") {
    const nextReconcileAt = input.checkedAt + (input.retryAfterMs ?? 60_000);
    if (!await markWorkerOutcomeUnknown(env.DB, worker, operation.id, input.checkedAt, leaseAt)) {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: "worker_state_persistence_conflict"
      };
    }
    const deferred = await transitionWorkerInfrastructureOperation(env.DB, {
      operationId: operation.id,
      expectedState: "reconciling",
      expectedLastCheckedAt: leaseAt,
      nextState: "outcome_unknown",
      now: input.checkedAt,
      nextReconcileAt,
      safeErrorCode: "cloudflare_resource_not_observed"
    });
    const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
    if (deferred.status === "error") {
      return { status: "reconciliation_required", operation: current, code: deferred.code };
    }
    if (!current) {
      return { status: "reconciliation_required", operation: null, code: "operation_not_found" };
    }
    return {
      status: "not_found",
      operation: current,
      nextReconcileAt: current.nextReconcileAt ?? input.checkedAt + 60_000
    };
  }

  const remoteWorkerId = provider.value.worker.workerId;
  const identityAlreadyPersisted = worker.infrastructureState === "resource_ready" &&
    worker.cloudflareWorkerId === remoteWorkerId;
  if (!identityAlreadyPersisted) {
    if (!["unmanaged", "resource_pending", "outcome_unknown"].includes(worker.infrastructureState) ||
        (worker.cloudflareWorkerId !== null && worker.cloudflareWorkerId !== remoteWorkerId)) {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: "worker_identity_persistence_conflict"
      };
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
         AND infrastructure_state IN ('unmanaged','resource_pending','outcome_unknown')
         AND (cloudflare_worker_id IS NULL OR cloudflare_worker_id = ?)
         AND EXISTS (
           SELECT 1 FROM worker_infrastructure_operations op
            WHERE op.id = ? AND op.state = 'reconciling'
              AND op.last_checked_at = ?
         )
    `).bind(
      remoteWorkerId,
      provider.value.worker.subdomain.enabled ? 1 : 0,
      provider.value.worker.subdomain.previewsEnabled ? 1 : 0,
      input.checkedAt,
      input.checkedAt,
      worker.id,
      worker.accountId,
      remoteWorkerId,
      operation.id,
      leaseAt
    ).run();

    if (persisted.meta.changes !== 1) {
      return {
        status: "reconciliation_required",
        operation: await getWorkerInfrastructureOperation(env.DB, operation.id),
        code: "worker_identity_persistence_conflict"
      };
    }
  }

  const completed = await transitionWorkerInfrastructureOperation(env.DB, {
    operationId: operation.id,
    expectedState: "reconciling",
    expectedLastCheckedAt: leaseAt,
    nextState: "succeeded",
    now: input.checkedAt,
    remoteWorkerId
  });
  const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
  if (completed.status !== "updated" || !current) {
    return {
      status: "reconciliation_required",
      operation: current,
      code: completed.status === "updated" ? "operation_not_found" : completed.code
    };
  }

  return { status: "reconciled", operation: current, providerStatus: "found" };
}
