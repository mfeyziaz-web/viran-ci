import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";
import {
  provisionCloudflareWorkerResource
} from "../src/services/cloudflare-worker-resource-provisioning";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const NOW = 1_800_000_000_000;
const TOKEN = "provisioning-test-token";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 3,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};
const API_BASE = "https://api.cloudflare.com/client/v4";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function workerResult(viranAccountId: string, workerName: string) {
  return {
    success: true,
    result: {
      id: "remote-worker-" + viranAccountId,
      name: workerName,
      created_on: "2026-12-11T00:00:00Z",
      updated_on: "2026-12-11T00:00:00Z",
      deployed_on: null,
      tags: ["viran-managed-v1:" + viranAccountId],
      subdomain: {
        enabled: false,
        previews_enabled: false,
        url: "https://viran-edge.example.workers.dev"
      }
    }
  };
}

async function setupWorker() {
  const accountLabel = "provision-" + crypto.randomUUID();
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

  const workerId = "provision-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, ?)
  `).bind(workerId, account.accountId, workerName, NOW, NOW).run();

  return { workerId, workerName, accountId: account.accountId, cloudflareAccountId: cfId };
}

function request(workerId: string, suffix: string) {
  return {
    workerId,
    operationId: "resource-op-" + suffix,
    idempotencyKey: "resource-key-" + suffix,
    requestFingerprint: "a".repeat(64),
    operationMarker: "VIRAN resource operation:" + suffix,
    requestedAt: NOW + 1
  };
}

describe("D1-backed Cloudflare Worker resource provisioning", () => {
  it("records the operation before creating the remote resource and persists its identity", async () => {
    const worker = await setupWorker();
    const calls: Array<{ method: string; url: string }> = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url: String(url) });
      if (method === "GET" && calls.length === 1) return response(404, { success: false });
      if (method === "POST") return response(200, { success: true, result: { name: worker.workerName } });
      return response(200, workerResult(worker.accountId, worker.workerName));
    };

    const suffix = crypto.randomUUID();
    const provisionRequest = request(worker.workerId, suffix);
    const result = await provisionCloudflareWorkerResource({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, provisionRequest);

    expect(result).toMatchObject({
      status: "provisioned",
      providerStatus: "created",
      operation: {
        state: "succeeded",
        operationType: "resource_create",
        remoteWorkerId: "remote-worker-" + worker.accountId
      }
    });
    expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(calls[1].url).toBe(API_BASE + "/accounts/" + worker.cloudflareAccountId + "/workers/workers");

    const persisted = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT cloudflare_worker_id, infrastructure_state,
             workers_dev_enabled, previews_enabled
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      cloudflare_worker_id: string;
      infrastructure_state: string;
      workers_dev_enabled: number;
      previews_enabled: number;
    }>();
    expect(persisted).toEqual({
      cloudflare_worker_id: "remote-worker-" + worker.accountId,
      infrastructure_state: "resource_ready",
      workers_dev_enabled: 0,
      previews_enabled: 0
    });

    const replay = await provisionCloudflareWorkerResource({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => {
        throw new Error("idempotent replay must not contact Cloudflare");
      }
    }, provisionRequest);
    expect(replay.status).toBe("already_processed");
  });

  it("holds the operation lock when the provider outcome is ambiguous", async () => {
    const worker = await setupWorker();
    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      calls.push(method);
      if (method === "GET") return response(404, { success: false });
      throw new Error("simulated timeout after POST");
    };

    const result = await provisionCloudflareWorkerResource({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, request(worker.workerId, crypto.randomUUID()));

    expect(result).toMatchObject({
      status: "outcome_unknown",
      operation: { state: "outcome_unknown", lastErrorCode: "cloudflare_creation_outcome_unknown" }
    });
    expect(calls).toEqual(["GET", "POST", "GET"]);

    const second = await provisionCloudflareWorkerResource({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => {
        throw new Error("unresolved operation must not be retried");
      }
    }, request(worker.workerId, crypto.randomUUID()));
    expect(second).toMatchObject({ status: "failed", code: "operation_state_conflict" });
  });

  it("marks a definitive provider rejection as failed without storing provider secrets", async () => {
    const worker = await setupWorker();
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      if ((init?.method ?? "GET") === "POST") {
        return response(403, { success: false, errors: [{ message: TOKEN }] });
      }
      return response(404, { success: false });
    };

    const result = await provisionCloudflareWorkerResource({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, request(worker.workerId, crypto.randomUUID()));

    expect(result).toMatchObject({
      status: "failed",
      operation: { state: "failed", lastErrorCode: "cloudflare_insufficient_permissions" },
      code: "insufficient_permissions"
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("failed");
  });
});
