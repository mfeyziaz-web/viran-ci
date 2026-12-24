import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { dispatchDueWorkerInfrastructureReconciliations } from "../src/services/worker-infrastructure-reconciliation-scheduler";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";

const NOW = 1_700_000_000_000;
const TOKEN = "scheduler-reconciliation-test-token";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 1,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};

async function setupStaleReconcilingOperation() {
  const accountLabel = "scheduler-reconcile-" + crypto.randomUUID();
  const cloudflareAccountId = crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  const registrationEnv: CloudflareAccountRegistrationEnv = {
    DB: env.PRODUCTION_MIGRATION_DB,
    tokenKeys: [TOKEN_KEY],
    verifyAccess: async () => ({ authorized: true })
  };
  const account = await registerCloudflareAccount(registrationEnv, {
    label: accountLabel, cloudflareAccountId, apiToken: TOKEN, requestedAt: NOW
  });
  if (account.status !== "registered") throw new Error("account_setup_failed");

  const workerId = "scheduler-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      created_at, updated_at, infrastructure_state
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, ?, 'outcome_unknown')
  `).bind(workerId, account.accountId, workerName, NOW, NOW).run();

  const operationId = "scheduler-op-" + crypto.randomUUID();
  const created = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
    id: operationId, workerId, accountId: account.accountId,
    operationType: "resource_create",
    idempotencyKey: "scheduler-key-" + crypto.randomUUID(),
    requestFingerprint: "c".repeat(64),
    operationMarker: "VIRAN resource operation:" + operationId,
    now: NOW
  });
  if (created.status !== "created") throw new Error("operation_setup_failed");

  const running = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
    operationId, expectedState: "queued", nextState: "running", now: NOW + 1
  });
  if (running.status !== "updated") throw new Error("operation_start_failed");
  const unknown = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
    operationId, expectedState: "running", nextState: "outcome_unknown",
    now: NOW + 2, nextReconcileAt: NOW + 3,
    safeErrorCode: "cloudflare_creation_outcome_unknown"
  });
  if (unknown.status !== "updated") throw new Error("operation_unknown_failed");
  const reconciling = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
    operationId, expectedState: "outcome_unknown", nextState: "reconciling", now: NOW + 4
  });
  if (reconciling.status !== "updated") throw new Error("operation_reconcile_setup_failed");

  return { operationId, accountId: account.accountId, workerName };
}

describe("Worker infrastructure reconciliation scheduler", () => {
  it("does not call Cloudflare when there are no due ambiguous operations", async () => {
    let calls = 0;
    const result = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => {
        calls += 1;
        return new Response("{}", { status: 500 });
      }
    }, { now: 1 });

    expect(result).toEqual({ status: "idle" });
    expect(calls).toBe(0);
  });

  it("reclaims stale reconciling operations and resumes with read-only provider calls", async () => {
    const fixture = await setupStaleReconcilingOperation();
    const methods: string[] = [];
    const result = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (_url, init) => {
        methods.push(init?.method ?? "GET");
        return new Response(JSON.stringify({
          success: false, errors: []
        }), { status: 404, headers: { "content-type": "application/json" } });
      }
    }, { now: NOW + 6 * 60 * 1000 });

    expect(result).toMatchObject({
      status: "processed", selected: 1, reclaimed: 1, deferred: 1,
      reconciled: 0, failed: 0
    });
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every(method => method === "GET")).toBe(true);

    const operation = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT state, last_error_code FROM worker_infrastructure_operations WHERE id = ?"
    ).bind(fixture.operationId).first<{ state: string; last_error_code: string | null }>();
    expect(operation).toEqual({
      state: "outcome_unknown",
      last_error_code: "cloudflare_resource_not_observed"
    });
  });

  it("rejects an invalid batch size before querying D1", async () => {
    await expect(dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY]
    }, { now: 1, maxOperations: 11 }))
      .rejects.toThrow("invalid_worker_reconciliation_scheduler_options");
  });

  it("rejects an invalid stale reconciliation interval", async () => {
    await expect(dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY]
    }, { now: NOW, staleReconciliationMs: 1 }))
      .rejects.toThrow("invalid_worker_reconciliation_scheduler_options");
  });

  it("allows only one concurrent scheduler to reclaim a stale operation", async () => {
    const fixture = await setupStaleReconcilingOperation();
    let calls = 0;
    let markFetchStarted!: () => void;
    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve; });
    const fetchGate = new Promise<void>(resolve => { releaseFetch = resolve; });
    const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      markFetchStarted();
      await fetchGate;
      expect(init?.method ?? "GET").toBe("GET");
      return new Response(JSON.stringify({ success: false, errors: [] }), {
        status: 404, headers: { "content-type": "application/json" }
      });
    };
    const now = NOW + 6 * 60 * 1000;
    const first = dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher
    }, { now });
    await fetchStarted;

    const second = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY],
      fetcher: async () => {
        calls += 1;
        return new Response("{}", { status: 500 });
      }
    }, { now });
    releaseFetch();
    const firstResult = await first;

    expect(second).toEqual({ status: "idle" });
    expect(firstResult).toMatchObject({
      status: "processed", selected: 1, reclaimed: 1, deferred: 1, failed: 0
    });
    expect(calls).toBe(1);
    const operation = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT state FROM worker_infrastructure_operations WHERE id = ?"
    ).bind(fixture.operationId).first<{ state: string }>();
    expect(operation?.state).toBe("outcome_unknown");
  });

  it("recovers after a transient D1 batch failure while reclaiming a stale lease", async () => {
    const fixture = await setupStaleReconcilingOperation();
    let failNextBatch = true;
    const flakyDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            if (failNextBatch) {
              failNextBatch = false;
              throw new Error("simulated_d1_unavailable");
            }
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;
    const now = NOW + 6 * 60 * 1000;
    const interrupted = await dispatchDueWorkerInfrastructureReconciliations({
      DB: flakyDb, tokenKeys: [TOKEN_KEY],
      fetcher: async () => new Response("{}", { status: 500 })
    }, { now });
    expect(interrupted).toMatchObject({
      status: "processed", selected: 1, reclaimed: 0, inProgress: 1
    });

    const retry = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY],
      fetcher: async (_url, init) => {
        expect(init?.method ?? "GET").toBe("GET");
        return new Response(JSON.stringify({ success: false, errors: [] }), {
          status: 404, headers: { "content-type": "application/json" }
        });
      }
    }, { now });
    expect(retry).toMatchObject({
      status: "processed", selected: 1, reclaimed: 1, deferred: 1, failed: 0
    });
    const operation = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT state FROM worker_infrastructure_operations WHERE id = ?"
    ).bind(fixture.operationId).first<{ state: string }>();
    expect(operation?.state).toBe("outcome_unknown");
  });

  it("releases the reconciliation lease after a provider fetch exception and retries only when due", async () => {
    const fixture = await setupStaleReconcilingOperation();
    const now = NOW + 6 * 60 * 1000;
    const interrupted = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY],
      fetcher: async () => { throw new Error("simulated_network_interruption"); }
    }, { now });
    expect(interrupted).toMatchObject({
      status: "processed", selected: 1, reclaimed: 1, deferred: 1, failed: 0
    });

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT state, next_reconcile_at AS nextReconcileAt FROM worker_infrastructure_operations WHERE id = ?"
    ).bind(fixture.operationId).first<{ state: string; nextReconcileAt: number }>();
    expect(row).toEqual({ state: "outcome_unknown", nextReconcileAt: now + 60_000 });

    const beforeDue = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY],
      fetcher: async () => { throw new Error("must_not_run_before_retry_time"); }
    }, { now: now + 30_000 });
    expect(beforeDue).toEqual({ status: "idle" });

    const retry = await dispatchDueWorkerInfrastructureReconciliations({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY],
      fetcher: async (_url, init) => {
        expect(init?.method ?? "GET").toBe("GET");
        return new Response(JSON.stringify({ success: false, errors: [] }), {
          status: 404, headers: { "content-type": "application/json" }
        });
      }
    }, { now: now + 60_001 });
    expect(retry.status).toBe("processed");
    if (retry.status !== "processed") {
      throw new Error("expected_scheduler_retry_to_process_due_operations");
    }
    expect(retry.reclaimed).toBe(0);
    expect(retry.failed).toBe(0);
    expect(retry.selected).toBeGreaterThan(0);
    expect(retry.deferred).toBe(retry.selected);
  });

});
