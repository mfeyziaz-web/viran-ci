import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";
import {
  deployCloudflareWorkerVersionOperation
} from "../src/services/cloudflare-worker-deployment";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const NOW = 1_800_000_300_000;
const TOKEN = "deployment-coordinator-test-token";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 3,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};
const VERSION_ID = "697f6eca-6276-4993-bfeb-53cbbbba6f10";
const DEPLOYMENT_ID = "797f6eca-6276-4993-bfeb-53cbbbba6f11";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

async function setupWorker() {
  const accountLabel = "deployment-coordinator-" + crypto.randomUUID();
  const cfId = crypto.randomUUID().replace(/-/g, "").slice(0, 32);
  const registrationEnv: CloudflareAccountRegistrationEnv = {
    DB: env.PRODUCTION_MIGRATION_DB,
    tokenKeys: [TOKEN_KEY],
    verifyAccess: async () => ({ authorized: true })
  };
  const account = await registerCloudflareAccount(registrationEnv, {
    label: accountLabel,
    cloudflareAccountId: cfId,
    apiToken: TOKEN,
    requestedAt: NOW
  });
  if (account.status !== "registered") throw new Error("account_setup_failed");

  const workerId = "deployment-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const remoteWorkerId = "remote-worker-" + crypto.randomUUID().replace(/-/g, "");
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      cloudflare_worker_id, latest_uploaded_version_id, infrastructure_state,
      workers_dev_enabled, previews_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, ?, 'version_ready', 0, 0, ?, ?)
  `).bind(workerId, account.accountId, workerName, remoteWorkerId, VERSION_ID, NOW, NOW).run();

  return {
    workerId,
    workerName,
    accountId: account.accountId,
    cloudflareAccountId: cfId,
    remoteWorkerId
  };
}

function request(workerId: string, suffix: string) {
  return {
    workerId,
    operationId: "deployment-op-" + suffix,
    idempotencyKey: "deployment-key-" + suffix,
    requestFingerprint: "a".repeat(64),
    operationTag: "viran-deployment-" + suffix,
    versionId: VERSION_ID,
    requestedAt: NOW + 1
  };
}

function workerPayload(worker: Awaited<ReturnType<typeof setupWorker>>) {
  return {
    success: true,
    result: {
      id: worker.remoteWorkerId,
      name: worker.workerName,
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
    result: {
      deployments: marker ? [{
        id: DEPLOYMENT_ID,
        created_on: "2026-12-11T00:02:00Z",
        annotations: { "workers/message": marker },
        versions: [{ version_id: VERSION_ID, percentage: 100 }]
      }] : []
    },
    result_info: { page: 1, per_page: 100, total_pages: 1, count: marker ? 1 : 0, total_count: marker ? 1 : 0 }
  };
}

describe("D1-backed Cloudflare Worker deployment", () => {
  it("deploys only the D1-recorded version and persists active deployment identity", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId, crypto.randomUUID());
    const marker = "VIRAN deployment operation:" + input.operationTag;
    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      calls.push(method + " " + String(url));
      if (calls.length === 1) return response(200, workerPayload(worker));
      if (method === "POST") return response(200, { success: true, result: { id: DEPLOYMENT_ID } });
      return response(200, deploymentList(calls.some(call => call.startsWith("POST ")) ? marker : undefined));
    };

    const result = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, input);

    expect(result).toMatchObject({
      status: "deployed",
      providerStatus: "created",
      operation: {
        state: "succeeded",
        operationType: "deployment_create",
        targetVersionId: VERSION_ID,
        remoteVersionId: VERSION_ID,
        remoteDeploymentId: DEPLOYMENT_ID
      }
    });
    expect(calls.map(call => call.split(" ")[0])).toEqual(["GET", "GET", "POST", "GET"]);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT active_version_id, active_deployment_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      active_version_id: string;
      active_deployment_id: string;
      infrastructure_state: string;
    }>();
    expect(row).toEqual({
      active_version_id: VERSION_ID,
      active_deployment_id: DEPLOYMENT_ID,
      infrastructure_state: "deployed"
    });

    const replay = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => { throw new Error("idempotent replay must not contact Cloudflare"); }
    }, input);
    expect(replay.status).toBe("already_processed");
  });

  it("holds the Worker lock when deployment outcome is ambiguous", async () => {
    const worker = await setupWorker();
    const input = request(worker.workerId, crypto.randomUUID());
    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      calls.push(method);
      if (calls.length === 1) return response(200, workerPayload(worker));
      if (method === "POST") throw new Error("simulated deployment timeout");
      return response(200, deploymentList());
    };

    const result = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, input);
    expect(result).toMatchObject({
      status: "outcome_unknown",
      operation: { state: "outcome_unknown", operationType: "deployment_create" }
    });
    expect(calls).toEqual(["GET", "GET", "POST", "GET"]);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("outcome_unknown");

    const replay = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => { throw new Error("unknown outcome must not retry provider mutation"); }
    }, input);
    expect(replay).toMatchObject({
      status: "in_progress",
      operation: { state: "outcome_unknown" }
    });
    expect(calls).toEqual(["GET", "GET", "POST", "GET"]);
  });

  it("rejects a deployment request for a version other than the latest uploaded version", async () => {
    const worker = await setupWorker();
    let calls = 0;
    const result = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => { calls += 1; throw new Error("must not call Cloudflare"); }
    }, { ...request(worker.workerId, crypto.randomUUID()), versionId: "897f6eca-6276-4993-bfeb-53cbbbba6f12" });

    expect(result).toMatchObject({
      status: "failed",
      code: "worker_not_ready_for_deployment",
      operation: { state: "cancelled" }
    });
    expect(calls).toBe(0);
  });

  it("restores the prior state after a definitive permission rejection", async () => {
    const worker = await setupWorker();
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      if ((init?.method ?? "GET") === "POST") return response(403, { success: false });
      if (String(_url).includes("/deployments")) return response(200, deploymentList());
      return response(200, workerPayload(worker));
    };

    const result = await deployCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, request(worker.workerId, crypto.randomUUID()));

    expect(result).toMatchObject({
      status: "failed",
      code: "insufficient_permissions",
      operation: { state: "failed", lastErrorCode: "cloudflare_insufficient_permissions" }
    });
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state, active_version_id FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{ infrastructure_state: string; active_version_id: string | null }>();
    expect(row).toEqual({ infrastructure_state: "version_ready", active_version_id: null });
  });
});
