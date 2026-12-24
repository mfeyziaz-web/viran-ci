import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";
import { deployCloudflareWorkerVersionOperation } from "../src/services/cloudflare-worker-deployment";
import { reconcileCloudflareWorkerDeploymentOperation } from "../src/services/cloudflare-worker-deployment-reconciliation";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_400_000;
const TOKEN = "deployment-reconciliation-test-token";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 3, status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};
const VERSION_ID = "697f6eca-6276-4993-bfeb-53cbbbba6f10";
const DEPLOYMENT_ID = "797f6eca-6276-4993-bfeb-53cbbbba6f11";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" }
  });
}

async function setupWorker() {
  const accountLabel = "deployment-reconcile-" + crypto.randomUUID();
  const cfId = crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  const account = await registerCloudflareAccount({
    DB: env.PRODUCTION_MIGRATION_DB,
    tokenKeys: [TOKEN_KEY],
    verifyAccess: async () => ({ authorized: true })
  } satisfies CloudflareAccountRegistrationEnv, {
    label: accountLabel, cloudflareAccountId: cfId,
    apiToken: TOKEN, requestedAt: NOW
  });
  if (account.status !== "registered") throw new Error("account_setup_failed");
  const workerId = "deployment-reconcile-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const remoteWorkerId = "remote-worker-" + crypto.randomUUID().replace(/-/g, "");
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      cloudflare_worker_id, latest_uploaded_version_id, infrastructure_state,
      workers_dev_enabled, previews_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, ?, 'version_ready', 0, 0, ?, ?)
  `).bind(workerId, account.accountId, workerName, remoteWorkerId, VERSION_ID, NOW, NOW).run();
  return { workerId, workerName, accountId: account.accountId, cloudflareAccountId: cfId, remoteWorkerId };
}

function request(workerId: string) {
  const suffix = crypto.randomUUID();
  return {
    workerId, operationId: "deployment-reconcile-op-" + suffix,
    idempotencyKey: "deployment-reconcile-key-" + suffix,
    requestFingerprint: "b".repeat(64),
    operationTag: "deployment-reconcile-" + suffix,
    versionId: VERSION_ID, requestedAt: NOW + 1
  };
}

function workerPayload(worker: Awaited<ReturnType<typeof setupWorker>>) {
  return {
    success: true,
    result: {
      id: worker.remoteWorkerId, name: worker.workerName,
      created_on: "2026-12-11T00:00:00Z",
      updated_on: "2026-12-11T00:00:00Z",
      deployed_on: null,
      tags: ["viran-managed-v1:" + worker.accountId],
      subdomain: { enabled: false, previews_enabled: false }
    }
  };
}

function deploymentList(marker?: string) {
  return {
    success: true,
    result: { deployments: marker ? [{
      id: DEPLOYMENT_ID, created_on: "2026-12-11T00:02:00Z",
      annotations: { "workers/message": marker },
      versions: [{ version_id: VERSION_ID, percentage: 100 }]
    }] : [] },
    result_info: { page: 1, per_page: 100, total_pages: 1, count: marker ? 1 : 0, total_count: marker ? 1 : 0 }
  };
}

describe("D1-backed Worker deployment reconciliation", () => {
  it("recovers an ambiguous deployment by marker using GET only", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId);
    const marker = "VIRAN deployment operation:" + input.operationTag;
    const calls: string[] = [];
    const deployFetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      calls.push(method + " " + String(url));
      if (calls.length === 1) return response(200, workerPayload(worker));
      if (method === "POST") throw new Error("simulated deployment timeout");
      return response(200, deploymentList());
    };
    const deploymentEnv = { DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher: deployFetcher };
    const deployed = await deployCloudflareWorkerVersionOperation(deploymentEnv, input);
    expect(deployed).toMatchObject({ status: "outcome_unknown", operation: { state: "outcome_unknown" } });
    expect(calls.map(x => x.split(" ")[0])).toEqual(["GET", "GET", "POST", "GET"]);

    const reconcileCalls: string[] = [];
    const reconcileFetcher: CloudflareApiFetch = async (url, init) => {
      reconcileCalls.push((init?.method ?? "GET") + " " + String(url));
      if (reconcileCalls.length === 1) return response(200, workerPayload(worker));
      return response(200, deploymentList(marker));
    };
    const result = await reconcileCloudflareWorkerDeploymentOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher: reconcileFetcher
    }, { operationId: input.operationId, checkedAt: NOW + 2 });
    expect(result).toMatchObject({
      status: "reconciled", deploymentId: DEPLOYMENT_ID, versionId: VERSION_ID,
      operation: { state: "succeeded", remoteVersionId: VERSION_ID, remoteDeploymentId: DEPLOYMENT_ID }
    });
    expect(reconcileCalls.map(x => x.split(" ")[0])).toEqual(["GET", "GET"]);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT active_version_id, active_deployment_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      active_version_id: string; active_deployment_id: string; infrastructure_state: string;
    }>();
    expect(row).toEqual({
      active_version_id: VERSION_ID, active_deployment_id: DEPLOYMENT_ID,
      infrastructure_state: "deployed"
    });
  });

  it("keeps the Worker locked when the deployment marker is not visible", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId);
    const marker = "VIRAN deployment operation:" + input.operationTag;
    const deployFetcher: CloudflareApiFetch = async (_url, init) => {
      if ((init?.method ?? "GET") === "POST") throw new Error("simulated timeout");
      return response(200, String(_url).includes("/deployments") ? deploymentList() : workerPayload(worker));
    };
    await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher: deployFetcher
    }, input);

    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls.push(init?.method ?? "GET");
      return response(200, String(url).includes("/deployments") ? deploymentList() : workerPayload(worker));
    };
    const result = await reconcileCloudflareWorkerDeploymentOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher
    }, { operationId: input.operationId, checkedAt: NOW + 3 });
    expect(result).toMatchObject({ status: "not_found", operation: { state: "outcome_unknown" } });
    expect(calls).toEqual(["GET", "GET"]);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("outcome_unknown");
    expect(marker).toContain(input.operationTag);
  });
  it("recovers a stale running deployment after a crash using GET only", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId);
    const created = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      id: input.operationId, workerId: worker.workerId, accountId: worker.accountId,
      operationType: "deployment_create", idempotencyKey: input.idempotencyKey,
      requestFingerprint: input.requestFingerprint, operationMarker: input.operationTag,
      targetVersionId: input.versionId, now: NOW + 1
    });
    expect(created.status).toBe("created");
    const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.operationId, expectedState: "queued", nextState: "running", now: NOW + 2
    });
    expect(started.status).toBe("updated");
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE workers SET infrastructure_state = 'deployment_pending', updated_at = ?
       WHERE id = ? AND infrastructure_state = 'version_ready'
    `).bind(NOW + 2, worker.workerId).run();

    const marker = "VIRAN deployment operation:" + input.operationTag;
    let calls = 0;
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls += 1;
      expect(init?.method ?? "GET").toBe("GET");
      return response(200, String(url).includes("/deployments")
        ? deploymentList(marker)
        : workerPayload(worker));
    };
    const envConfig = { DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher };
    const fresh = await reconcileCloudflareWorkerDeploymentOperation(envConfig, {
      operationId: input.operationId, checkedAt: NOW + 2 + 300_000 - 1
    });
    expect(fresh).toMatchObject({ status: "in_progress", operation: { state: "running" } });
    expect(calls).toBe(0);

    const recovered = await reconcileCloudflareWorkerDeploymentOperation(envConfig, {
      operationId: input.operationId, checkedAt: NOW + 2 + 300_000
    });
    expect(recovered).toMatchObject({
      status: "reconciled", deploymentId: DEPLOYMENT_ID, versionId: VERSION_ID,
      operation: { state: "succeeded", remoteDeploymentId: DEPLOYMENT_ID }
    });
    expect(calls).toBe(2);
  });


  it("does not overwrite a conflicting persisted deployment identity", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId);
    const marker = "VIRAN deployment operation:" + input.operationTag;
    const deployFetcher: CloudflareApiFetch = async (url, init) => {
      if ((init?.method ?? "GET") === "POST") throw new Error("simulated deployment timeout");
      return response(200, String(url).includes("/deployments")
        ? deploymentList()
        : workerPayload(worker));
    };
    const deployed = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher: deployFetcher
    }, input);
    expect(deployed.status).toBe("outcome_unknown");

    const conflictingDeploymentId = "997f6eca-6276-4993-bfeb-53cbbbba6f08";
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE workers SET active_deployment_id = ?
       WHERE id = ? AND infrastructure_state = 'outcome_unknown'
    `).bind(conflictingDeploymentId, worker.workerId).run();

    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls.push(init?.method ?? "GET");
      return response(200, String(url).includes("/deployments")
        ? deploymentList(marker)
        : workerPayload(worker));
    };
    const result = await reconcileCloudflareWorkerDeploymentOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher
    }, { operationId: input.operationId, checkedAt: NOW + 30_000 });

    expect(result).toMatchObject({
      status: "reconciliation_required",
      code: "remote_deployment_identity_conflict",
      operation: { state: "reconciling" }
    });
    expect(calls).toEqual(["GET", "GET"]);
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT active_version_id, active_deployment_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      active_version_id: string | null;
      active_deployment_id: string;
      infrastructure_state: string;
    }>();
    expect(row).toEqual({
      active_version_id: null,
      active_deployment_id: conflictingDeploymentId,
      infrastructure_state: "outcome_unknown"
    });
  });


  it("prevents a stale deployment reconciliation from committing after its lease is reclaimed", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId);
    const marker = "VIRAN deployment operation:" + input.operationTag;
    const deployFetcher: CloudflareApiFetch = async (url, init) => {
      if ((init?.method ?? "GET") === "POST") throw new Error("simulated deployment timeout");
      return response(200, String(url).includes("/deployments")
        ? deploymentList()
        : workerPayload(worker));
    };
    const created = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher: deployFetcher
    }, input);
    expect(created.status).toBe("outcome_unknown");

    let releaseOldFetch!: () => void;
    let markOldFetchStarted!: () => void;
    const oldFetchStarted = new Promise<void>(resolve => { markOldFetchStarted = resolve; });
    const oldFetchGate = new Promise<void>(resolve => { releaseOldFetch = resolve; });

    const oldAttempt = reconcileCloudflareWorkerDeploymentOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (url) => {
        markOldFetchStarted();
        await oldFetchGate;
        return response(200, String(url).includes("/deployments")
          ? deploymentList(marker)
          : workerPayload(worker));
      }
    }, { operationId: input.operationId, checkedAt: NOW + 40_000 });

    await oldFetchStarted;
    const reclaimed = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.operationId,
      expectedState: "reconciling",
      expectedLastCheckedAt: NOW + 40_000,
      nextState: "outcome_unknown",
      now: NOW + 6 * 60 * 1000,
      nextReconcileAt: NOW + 6 * 60 * 1000,
      safeErrorCode: "reconciliation_lease_expired"
    });
    expect(reclaimed.status).toBe("updated");

    const newAttempt = await reconcileCloudflareWorkerDeploymentOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (url) => response(200, String(url).includes("/deployments")
        ? deploymentList(marker)
        : workerPayload(worker))
    }, { operationId: input.operationId, checkedAt: NOW + 6 * 60 * 1000 + 1 });
    expect(newAttempt.status).toBe("reconciled");

    releaseOldFetch();
    const staleResult = await oldAttempt;
    expect(staleResult).toMatchObject({
      status: "reconciliation_required"
    });

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT active_version_id, active_deployment_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      active_version_id: string | null;
      active_deployment_id: string;
      infrastructure_state: string;
    }>();
    expect(row).toEqual({
      active_version_id: VERSION_ID,
      active_deployment_id: DEPLOYMENT_ID,
      infrastructure_state: "deployed"
    });
    const operation = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT state, last_checked_at FROM worker_infrastructure_operations WHERE id = ?"
    ).bind(input.operationId).first<{ state: string; last_checked_at: number }>();
    expect(operation).toEqual({
      state: "succeeded",
      last_checked_at: NOW + 6 * 60 * 1000 + 1
    });
  });

});
