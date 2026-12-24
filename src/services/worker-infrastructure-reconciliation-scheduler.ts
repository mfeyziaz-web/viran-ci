import type { CloudflareApiFetch } from "./cloudflare-workers-api";
import type { CloudflareAccountTokenKey } from "./cloudflare-account-token-crypto";
import { reconcileCloudflareWorkerResourceOperation } from "./cloudflare-worker-resource-reconciliation";
import { reconcileCloudflareWorkerVersionOperation } from "./cloudflare-worker-version-reconciliation";
import { reconcileCloudflareWorkerDeploymentOperation } from "./cloudflare-worker-deployment-reconciliation";
import {
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "./worker-infrastructure-operations";

interface DueOperationRow {
  id: string;
  operationType: "resource_create" | "version_upload" | "deployment_create";
  state: "outcome_unknown" | "reconciling";
  lastCheckedAt: number | null;
}

const DEFAULT_STALE_RECONCILIATION_MS = 5 * 60 * 1000;
const MIN_STALE_RECONCILIATION_MS = 60 * 1000;
const MAX_STALE_RECONCILIATION_MS = 24 * 60 * 60 * 1000;
const RETRY_AFTER_UNEXPECTED_ERROR_MS = 60 * 1000;

export interface WorkerInfrastructureReconciliationSchedulerEnv {
  DB: D1Database;
  tokenKeys: readonly CloudflareAccountTokenKey[];
  fetcher?: CloudflareApiFetch;
}

export interface WorkerInfrastructureReconciliationSchedulerOptions {
  now: number;
  maxOperations?: number;
  staleReconciliationMs?: number;
}

export type WorkerInfrastructureReconciliationSchedulerResult =
  | { status: "idle" }
  | {
      status: "processed";
      selected: number;
      reclaimed: number;
      reconciled: number;
      deferred: number;
      inProgress: number;
      failed: number;
    };

/**
 * Processes due ambiguous operations using read-only provider reconciliation.
 * Stale reconciling operations are first returned to outcome_unknown with a
 * compare-and-set transition, so only one scheduler invocation can reclaim
 * them. No provider mutation is ever repeated here.
 */
export async function dispatchDueWorkerInfrastructureReconciliations(
  env: WorkerInfrastructureReconciliationSchedulerEnv,
  options: WorkerInfrastructureReconciliationSchedulerOptions
): Promise<WorkerInfrastructureReconciliationSchedulerResult> {
  const maxOperations = options.maxOperations ?? 5;
  const staleReconciliationMs =
    options.staleReconciliationMs ?? DEFAULT_STALE_RECONCILIATION_MS;
  if (!Number.isSafeInteger(options.now) || options.now <= 0 ||
      !Number.isSafeInteger(maxOperations) || maxOperations < 1 ||
      maxOperations > 10 ||
      !Number.isSafeInteger(staleReconciliationMs) ||
      staleReconciliationMs < MIN_STALE_RECONCILIATION_MS ||
      staleReconciliationMs > MAX_STALE_RECONCILIATION_MS) {
    throw new Error("invalid_worker_reconciliation_scheduler_options");
  }

  const staleBefore = options.now - staleReconciliationMs;
  const due = await env.DB.prepare(`
    SELECT id, operation_type AS operationType, state,
           last_checked_at AS lastCheckedAt
      FROM worker_infrastructure_operations
     WHERE (
       (state = 'outcome_unknown'
         AND next_reconcile_at IS NOT NULL
         AND next_reconcile_at <= ?)
       OR
       (state = 'reconciling'
         AND last_checked_at IS NOT NULL
         AND last_checked_at <= ?)
     )
       AND operation_type IN ('resource_create', 'version_upload', 'deployment_create')
     ORDER BY COALESCE(next_reconcile_at, last_checked_at) ASC, created_at ASC
     LIMIT ?
  `).bind(options.now, staleBefore, maxOperations).all<DueOperationRow>();

  const operations = due.results ?? [];
  if (operations.length === 0) return { status: "idle" };

  let reclaimed = 0;
  let reconciled = 0;
  let deferred = 0;
  let inProgress = 0;
  let failed = 0;

  for (const operation of operations) {
    if (operation.state === "reconciling") {
      const reclaimedOperation = await transitionWorkerInfrastructureOperation(env.DB, {
        operationId: operation.id,
        expectedState: "reconciling",
        nextState: "outcome_unknown",
        now: options.now,
        expectedLastCheckedAt: operation.lastCheckedAt ?? undefined,
        nextReconcileAt: options.now,
        safeErrorCode: "reconciliation_lease_expired"
      });
      if (reclaimedOperation.status !== "updated") {
        inProgress += 1;
        continue;
      }
      reclaimed += 1;
    }

    try {
      const input = { operationId: operation.id, checkedAt: options.now };
      const envWithFetcher = {
        DB: env.DB, tokenKeys: env.tokenKeys,
        ...(env.fetcher ? { fetcher: env.fetcher } : {})
      };
      const result = operation.operationType === "resource_create"
        ? await reconcileCloudflareWorkerResourceOperation(envWithFetcher, input)
        : operation.operationType === "version_upload"
          ? await reconcileCloudflareWorkerVersionOperation(envWithFetcher, input)
          : await reconcileCloudflareWorkerDeploymentOperation(envWithFetcher, input);

      if (result.status === "reconciled" || result.status === "already_processed") {
        reconciled += 1;
      } else if (result.status === "not_found" || result.status === "deferred") {
        deferred += 1;
      } else if (result.status === "in_progress") {
        inProgress += 1;
      } else {
        failed += 1;
      }
    } catch {
      // If an exception interrupts reconciliation, release its state lock for
      // a later read-only attempt. A stale-state scan is the crash-safety net.
      try {
        const current = await getWorkerInfrastructureOperation(env.DB, operation.id);
        if (current?.state === "reconciling") {
          await transitionWorkerInfrastructureOperation(env.DB, {
            operationId: operation.id,
            expectedState: "reconciling",
            expectedLastCheckedAt: options.now,
            nextState: "outcome_unknown",
            now: options.now,
            nextReconcileAt: options.now + RETRY_AFTER_UNEXPECTED_ERROR_MS,
            safeErrorCode: "reconciliation_unexpected_error"
          });
        }
      } catch {
        // Keep failures private; the stale-state scan can recover the operation.
      }
      failed += 1;
    }
  }

  return {
    status: "processed", selected: operations.length, reclaimed,
    reconciled, deferred, inProgress, failed
  };
}
