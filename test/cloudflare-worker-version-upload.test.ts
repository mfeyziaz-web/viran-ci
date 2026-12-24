import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";
import {
  uploadCloudflareWorkerVersion
} from "../src/services/cloudflare-worker-version-upload";
import { fingerprintCloudflareWorkerVersionModules } from "../src/services/cloudflare-worker-version-api";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const NOW = 1_800_000_100_000;
const TOKEN = "version-upload-test-token";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 3,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};
const API_BASE = "https://api.cloudflare.com/client/v4";
const MODULE = {
  name: "index.js",
  contentType: "application/javascript+module" as const,
  contentBase64: "ZXhwb3J0IGRlZmF1bHQgewogIGZldGNoKCkgewogICAgcmV0dXJuIG5ldyBSZXNwb25zZSgnb2snKTsKICB9Cn0="
};
const VERSION_ID = "497f6eca-6276-4993-bfeb-53cbbbba6f08";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

async function setupWorker() {
  const accountLabel = "version-upload-" + crypto.randomUUID();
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

  const workerId = "version-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const remoteWorkerId = "remote-worker-" + crypto.randomUUID().replace(/-/g, "");
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      cloudflare_worker_id, infrastructure_state, workers_dev_enabled,
      previews_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, 'resource_ready', 0, 0, ?, ?)
  `).bind(workerId, account.accountId, workerName, remoteWorkerId, NOW, NOW).run();

  return {
    workerId,
    workerName,
    accountId: account.accountId,
    cloudflareAccountId: cfId,
    remoteWorkerId
  };
}

async function request(workerId: string, suffix: string) {
  return {
    workerId,
    operationId: "version-op-" + suffix,
    idempotencyKey: "version-key-" + suffix,
    requestFingerprint: await fingerprintCloudflareWorkerVersionModules("index.js", [MODULE]),
    operationTag: "viran-version-" + suffix,
    mainModule: "index.js",
    modules: [MODULE],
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

async function versionMessage(): Promise<string> {
  const canonical = JSON.stringify({
    mainModule: "index.js",
    modules: [MODULE]
  });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const fingerprint = [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
  return "VIRAN managed version sha256:" + fingerprint;
}

function versionList(tag?: string, message?: string) {
  return {
    success: true,
    result: tag ? [{
      id: VERSION_ID,
      number: 1,
      created_on: "2026-12-11T00:01:00Z",
      annotations: { "workers/tag": tag, "workers/message": message }
    }] : [],
    result_info: { page: 1, per_page: 100, total_pages: 1, count: tag ? 1 : 0, total_count: tag ? 1 : 0 }
  };
}

describe("D1-backed Cloudflare Worker version upload", () => {
  it.each([["null", null], ["undefined", undefined], ["array", []]])(
    "rejects malformed upload input (%s) before dependency work",
    async (_label, malformed) => {
      let fetchCalls = 0;
      const result = await uploadCloudflareWorkerVersion({
        DB: env.PRODUCTION_MIGRATION_DB,
        tokenKeys: [TOKEN_KEY],
        fetcher: async () => {
          fetchCalls += 1;
          throw new Error("malformed input must not reach Cloudflare");
        }
      }, malformed as unknown as Parameters<typeof uploadCloudflareWorkerVersion>[1]);
      expect(result).toEqual({
        status: "failed",
        operation: null,
        code: "invalid_input"
      });
      expect(fetchCalls).toBe(0);
    }
  );

  it("records the operation, uploads with deploy=false, and persists the version identity", async () => {
    const worker = await setupWorker();
    const input = await request(worker.workerId, crypto.randomUUID());
    const message = await versionMessage();
    const calls: Array<{ method: string; url: string }> = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      calls.push({ method, url: String(url) });
      if (calls.length === 1) return response(200, workerPayload(worker));
      if (calls.length === 2) return response(200, versionList());
      if (method === "POST") return response(200, { success: true, result: { id: VERSION_ID, number: 1 } });
      return response(200, versionList(input.operationTag, message));
    };

    const result = await uploadCloudflareWorkerVersion({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, input);

    expect(result).toMatchObject({
      status: "uploaded",
      providerStatus: "created",
      operation: {
        state: "succeeded",
        operationType: "version_upload",
        remoteWorkerId: null,
        remoteVersionId: VERSION_ID
      }
    });
    expect(calls.map(call => call.method)).toEqual(["GET", "GET", "POST", "GET"]);
    expect(calls[2].url).toBe(
      API_BASE + "/accounts/" + worker.cloudflareAccountId +
      "/workers/workers/" + worker.remoteWorkerId + "/versions?deploy=false"
    );

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT latest_uploaded_version_id, infrastructure_state, active_version_id
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      latest_uploaded_version_id: string;
      infrastructure_state: string;
      active_version_id: string | null;
    }>();
    expect(row).toEqual({
      latest_uploaded_version_id: VERSION_ID,
      infrastructure_state: "version_ready",
      active_version_id: null
    });

    const replay = await uploadCloudflareWorkerVersion({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => { throw new Error("replay must not contact Cloudflare"); }
    }, input);
    expect(replay.status).toBe("already_processed");
  });

  it("holds the Worker lock when upload outcome cannot be observed", async () => {
    const worker = await setupWorker();
    const input = await request(worker.workerId, crypto.randomUUID());
    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      calls.push(method);
      if (calls.length === 1) return response(200, workerPayload(worker));
      if (calls.length === 2) return response(200, versionList());
      if (method === "POST") throw new Error("simulated upload timeout");
      return response(200, versionList());
    };

    const result = await uploadCloudflareWorkerVersion({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, input);
    expect(result).toMatchObject({
      status: "outcome_unknown",
      operation: { state: "outcome_unknown", operationType: "version_upload" }
    });
    expect(calls).toEqual(["GET", "GET", "POST", "GET"]);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("outcome_unknown");

    const replay = await uploadCloudflareWorkerVersion({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async () => { throw new Error("unknown outcome must not trigger another provider request"); }
    }, input);
    expect(replay).toMatchObject({
      status: "in_progress",
      operation: { state: "outcome_unknown" }
    });
    expect(calls).toEqual(["GET", "GET", "POST", "GET"]);
  });

  it("restores the previous Worker state after a definitive provider rejection", async () => {
    const worker = await setupWorker();
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      if ((init?.method ?? "GET") === "POST") return response(403, { success: false });
      if (String(_url).includes("/versions?")) return response(200, versionList());
      return response(200, workerPayload(worker));
    };

    const result = await uploadCloudflareWorkerVersion({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, await request(worker.workerId, crypto.randomUUID()));

    expect(result).toMatchObject({
      status: "failed",
      code: "insufficient_permissions",
      operation: { state: "failed", lastErrorCode: "cloudflare_insufficient_permissions" }
    });
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state, latest_uploaded_version_id FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{
      infrastructure_state: string;
      latest_uploaded_version_id: string | null;
    }>();
    expect(row).toEqual({
      infrastructure_state: "resource_ready",
      latest_uploaded_version_id: null
    });
  });
});
