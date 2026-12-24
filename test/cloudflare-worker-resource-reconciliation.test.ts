import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";
import {
  reconcileCloudflareWorkerResourceOperation
} from "../src/services/cloudflare-worker-resource-reconciliation";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_100_000;
const TOKEN = "reconciliation-test-token";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 3,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function workerResult(accountId: string, workerName: string) {
  return {
    success: true,
    result: {
      id: "remote-worker-" + accountId,
      name: workerName,
      created_on: "2026-12-11T00:00:00Z",
      updated_on: "2026-12-11T00:00:00Z",
      deployed_on: null,
      tags: ["viran-managed-v1:" + accountId],
      subdomain: {
        enabled: false,
        previews_enabled: false,
        url: "https://viran-edge.example.workers.dev"
      }
    }
  };
}

async function setupUnknownOperation(initialState: "outcome_unknown" | "running" = "outcome_unknown") {
  const initialWorkerState = initialState === "running" ? "unmanaged" : "outcome_unknown";
  const accountLabel = "reconcile-" + crypto.randomUUID();
  const cloudflareAccountId = crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  const registrationEnv: CloudflareAccountRegistrationEnv = {
    DB: env.PRODUCTION_MIGRATION_DB,
    tokenKeys: [TOKEN_KEY],
    verifyAccess: async () => ({ authorized: true })
  };
  const account = await registerCloudflareAccount(registrationEnv, {
    label: accountLabel,
    cloudflareAccountId,
    apiToken: TOKEN,
    requestedAt: NOW
  });
  if (account.status !== "registered") throw new Error("account_setup_failed");

  const workerId = "reconcile-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      created_at, updated_at, infrastructure_state
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, ?, ?)
  `).bind(workerId, account.accountId, workerName, NOW, NOW, initialWorkerState).run();

  const operationId = "reconcile-op-" + crypto.randomUUID();
  const created = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
    id: operationId,
    workerId,
    accountId: account.accountId,
    operationType: "resource_create",
    idempotencyKey: "reconcile-key-" + crypto.randomUUID(),
    requestFingerprint: "b".repeat(64),
    operationMarker: "VIRAN resource operation:" + operationId,
    now: NOW
  });
  if (created.status !== "created") throw new Error("operation_setup_failed");

  const running = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
    operationId,
    expectedState: "queued",
    nextState: "running",
    now: NOW + 1
  });
  if (running.status !== "updated") throw new Error("operation_start_failed");

  if (initialState === "outcome_unknown") {
    const unknown = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId,
      expectedState: "running",
      nextState: "outcome_unknown",
      now: NOW + 2,
      nextReconcileAt: NOW + 3,
      safeErrorCode: "cloudflare_creation_outcome_unknown"
    });
    if (unknown.status !== "updated") throw new Error("operation_unknown_failed");
  }

  return { workerId, workerName, accountId: account.accountId, cloudflareAccountId, operationId };
}

describe("D1-backed Cloudflare Worker resource reconciliation", () => {
  it("recovers an owned resource with GET only and completes the operation", async () => {
    const fixture = await setupUnknownOperation();
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return response(200, workerResult(fixture.accountId, fixture.workerName));
    };

    const result = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, {
      operationId: fixture.operationId,
      checkedAt: NOW + 10
    });

    expect(result).toMatchObject({
      status: "reconciled",
      providerStatus: "found",
      operation: {
        state: "succeeded",
        remoteWorkerId: "remote-worker-" + fixture.accountId
      }
    });
    expect(methods).toEqual(["GET"]);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT cloudflare_worker_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(fixture.workerId).first<{
      cloudflare_worker_id: string;
      infrastructure_state: string;
    }>();
    expect(row).toEqual({
      cloudflare_worker_id: "remote-worker-" + fixture.accountId,
      infrastructure_state: "resource_ready"
    });
  });

  it("keeps a missing resource locked for later read-only reconciliation", async () => {
    const fixture = await setupUnknownOperation();
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return response(404, { success: false, errors: [] });
    };

    const result = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, {
      operationId: fixture.operationId,
      checkedAt: NOW + 10,
      retryAfterMs: 120_000
    });

    expect(result).toMatchObject({
      status: "not_found",
      nextReconcileAt: NOW + 120_010,
      operation: { state: "outcome_unknown", lastErrorCode: "cloudflare_resource_not_observed" }
    });
    expect(methods).toEqual(["GET"]);
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(fixture.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("outcome_unknown");
  });

  it("finishes an operation when the Worker identity was persisted before a prior interruption", async () => {
    const fixture = await setupUnknownOperation();
    const remoteWorkerId = "remote-worker-" + fixture.accountId;
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, infrastructure_state = 'resource_ready'
       WHERE id = ?
    `).bind(remoteWorkerId, fixture.workerId).run();
    const reconciling = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: fixture.operationId,
      expectedState: "outcome_unknown",
      nextState: "reconciling",
      now: NOW + 5
    });
    if (reconciling.status !== "updated") throw new Error("operation_reconcile_setup_failed");

    const result = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => response(200, workerResult(fixture.accountId, fixture.workerName))
    }, {
      operationId: fixture.operationId,
      checkedAt: NOW + 10
    });

    expect(result).toMatchObject({
      status: "reconciled",
      operation: { state: "succeeded", remoteWorkerId }
    });
  });

  it("prevents a stale reconciliation attempt from committing after its lease is reclaimed", async () => {
    const fixture = await setupUnknownOperation();
    let releaseOldFetch!: () => void;
    let markOldFetchStarted!: () => void;
    const oldFetchStarted = new Promise<void>(resolve => { markOldFetchStarted = resolve; });
    const oldFetchGate = new Promise<void>(resolve => { releaseOldFetch = resolve; });

    const oldAttempt = reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => {
        markOldFetchStarted();
        await oldFetchGate;
        return response(200, workerResult(fixture.accountId, fixture.workerName));
      }
    }, { operationId: fixture.operationId, checkedAt: NOW + 10 });

    await oldFetchStarted;
    const reclaimed = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: fixture.operationId,
      expectedState: "reconciling",
      expectedLastCheckedAt: NOW + 10,
      nextState: "outcome_unknown",
      now: NOW + 6 * 60 * 1000,
      nextReconcileAt: NOW + 6 * 60 * 1000,
      safeErrorCode: "reconciliation_lease_expired"
    });
    expect(reclaimed.status).toBe("updated");

    const newAttempt = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => response(200, workerResult(fixture.accountId, fixture.workerName))
    }, { operationId: fixture.operationId, checkedAt: NOW + 6 * 60 * 1000 + 1 });
    expect(newAttempt.status).toBe("reconciled");

    releaseOldFetch();
    const staleResult = await oldAttempt;
    expect(staleResult).toMatchObject({
      status: "reconciliation_required",
      code: "worker_identity_persistence_conflict"
    });

    const operation = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT state, last_checked_at FROM worker_infrastructure_operations WHERE id = ?"
    ).bind(fixture.operationId).first<{ state: string; last_checked_at: number }>();
    expect(operation).toEqual({
      state: "succeeded",
      last_checked_at: NOW + 6 * 60 * 1000 + 1
    });
  });


  it("does not reconcile a running operation before its stale lease threshold", async () => {
    const fixture = await setupUnknownOperation("running");
    let calls = 0;
    const result = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => {
        calls += 1;
        return response(200, workerResult(fixture.accountId, fixture.workerName));
      }
    }, {
      operationId: fixture.operationId,
      checkedAt: NOW + 30_000
    });

    expect(result).toMatchObject({ status: "in_progress", operation: { state: "running" } });
    expect(calls).toBe(0);
  });

  it("recovers a stale running operation with GET only after a process interruption", async () => {
    const fixture = await setupUnknownOperation("running");
    const methods: string[] = [];
    const result = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (_url, init) => {
        methods.push(init?.method ?? "GET");
        return response(200, workerResult(fixture.accountId, fixture.workerName));
      }
    }, {
      operationId: fixture.operationId,
      checkedAt: NOW + 5 * 60 * 1000 + 2
    });

    expect(result).toMatchObject({
      status: "reconciled",
      operation: { state: "succeeded", remoteWorkerId: "remote-worker-" + fixture.accountId }
    });
    expect(methods).toEqual(["GET"]);
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT cloudflare_worker_id, infrastructure_state FROM workers WHERE id = ?"
    ).bind(fixture.workerId).first<{ cloudflare_worker_id: string; infrastructure_state: string }>();
    expect(row).toEqual({
      cloudflare_worker_id: "remote-worker-" + fixture.accountId,
      infrastructure_state: "resource_ready"
    });
  });

  it("moves a stale running operation to outcome_unknown when GET cannot observe the resource", async () => {
    const fixture = await setupUnknownOperation("running");
    const methods: string[] = [];
    const result = await reconcileCloudflareWorkerResourceOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (_url, init) => {
        methods.push(init?.method ?? "GET");
        return response(404, { success: false, errors: [] });
      }
    }, {
      operationId: fixture.operationId,
      checkedAt: NOW + 5 * 60 * 1000 + 2,
      retryAfterMs: 90_000
    });

    expect(result).toMatchObject({
      status: "not_found",
      operation: { state: "outcome_unknown", lastErrorCode: "cloudflare_resource_not_observed" },
      nextReconcileAt: NOW + 5 * 60 * 1000 + 2 + 90_000
    });
    expect(methods).toEqual(["GET"]);
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(fixture.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("outcome_unknown");
  });

});
