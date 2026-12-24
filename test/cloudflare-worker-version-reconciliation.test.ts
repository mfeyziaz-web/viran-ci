import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv
} from "../src/services/cloudflare-account-registration";
import type { CloudflareAccountTokenKey } from "../src/services/cloudflare-account-token-crypto";
import {
  fingerprintCloudflareWorkerVersionModules
} from "../src/services/cloudflare-worker-version-api";
import {
  reconcileCloudflareWorkerVersionOperation
} from "../src/services/cloudflare-worker-version-reconciliation";
import {
  uploadCloudflareWorkerVersion
} from "../src/services/cloudflare-worker-version-upload";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_200_000;
const TOKEN = "version-reconcile-test-token";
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
const VERSION_ID = "597f6eca-6276-4993-bfeb-53cbbbba6f08";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

async function setupWorker() {
  const accountLabel = "version-reconcile-" + crypto.randomUUID();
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

  const workerId = "version-reconcile-worker-" + crypto.randomUUID();
  const workerName = "viran-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const remoteWorkerId = "remote-worker-" + crypto.randomUUID().replace(/-/g, "");
  await env.PRODUCTION_MIGRATION_DB.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status, protocol_capabilities_json,
      cloudflare_worker_id, infrastructure_state, workers_dev_enabled,
      previews_enabled, created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', '{}', ?, 'resource_ready', 0, 0, ?, ?)
  `).bind(workerId, account.accountId, workerName, remoteWorkerId, NOW, NOW).run();

  return { workerId, workerName, accountId: account.accountId, cloudflareAccountId: cfId, remoteWorkerId };
}

async function request(workerId: string, suffix: string) {
  return {
    workerId,
    operationId: "version-reconcile-op-" + suffix,
    idempotencyKey: "version-reconcile-key-" + suffix,
    requestFingerprint: await fingerprintCloudflareWorkerVersionModules("index.js", [MODULE]),
    operationTag: "viran-reconcile-" + suffix,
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

function versionList(tag?: string, fingerprint?: string) {
  return {
    success: true,
    result: tag ? [{
      id: VERSION_ID,
      number: 1,
      created_on: "2026-12-11T00:01:00Z",
      annotations: {
        "workers/tag": tag,
        "workers/message": "VIRAN managed version sha256:" + fingerprint
      }
    }] : [],
    result_info: { page: 1, per_page: 100, total_pages: 1, count: tag ? 1 : 0, total_count: tag ? 1 : 0 }
  };
}

async function createUnknownOperation(worker: Awaited<ReturnType<typeof setupWorker>>) {
  const input = await request(worker.workerId, crypto.randomUUID());
  const fetcher: CloudflareApiFetch = async (_url, init) => {
    const method = init?.method ?? "GET";
    if (method === "POST") throw new Error("simulated upload timeout");
    return response(200, method === "GET" && String(_url).includes("/versions?")
      ? versionList()
      : workerPayload(worker));
  };
  const result = await uploadCloudflareWorkerVersion({
    DB: env.PRODUCTION_MIGRATION_DB,
    tokenKeys: [TOKEN_KEY],
    fetcher
  }, input);
  expect(result.status).toBe("outcome_unknown");
  return { input, fingerprint: input.requestFingerprint };
}

describe("D1-backed Cloudflare Worker version reconciliation", () => {
  it("recovers a version by immutable tag and content fingerprint using GET only", async () => {
    const worker = await setupWorker();
    const { input, fingerprint } = await createUnknownOperation(worker);
    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls.push((init?.method ?? "GET") + " " + String(url));
      return response(200, String(url).includes("/versions?")
        ? versionList(input.operationTag, fingerprint)
        : workerPayload(worker));
    };

    const result = await reconcileCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, { operationId: input.operationId, checkedAt: NOW + 10_000 });

    expect(result).toMatchObject({
      status: "reconciled",
      versionId: VERSION_ID,
      operation: { state: "succeeded", remoteVersionId: VERSION_ID }
    });
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.startsWith("GET "))).toBe(true);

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
  });

  it("keeps the Worker locked when the version is not yet visible", async () => {
    const worker = await setupWorker();
    const { input } = await createUnknownOperation(worker);
    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls.push(init?.method ?? "GET");
      return response(200, String(url).includes("/versions?")
        ? versionList()
        : workerPayload(worker));
    };

    const result = await reconcileCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher
    }, { operationId: input.operationId, checkedAt: NOW + 20_000 });

    expect(result).toMatchObject({
      status: "not_found",
      operation: { state: "outcome_unknown" }
    });
    expect(calls).toEqual(["GET", "GET"]);
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT infrastructure_state FROM workers WHERE id = ?"
    ).bind(worker.workerId).first<{ infrastructure_state: string }>();
    expect(row?.infrastructure_state).toBe("outcome_unknown");
  });
  it("recovers a stale running upload after a crash using GET only", async () => {
    const worker = await setupWorker();
    const input = await request(worker.workerId, crypto.randomUUID());
    const created = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      id: input.operationId, workerId: worker.workerId, accountId: worker.accountId,
      operationType: "version_upload", idempotencyKey: input.idempotencyKey,
      requestFingerprint: input.requestFingerprint, operationMarker: input.operationTag,
      now: NOW + 1
    });
    expect(created.status).toBe("created");
    const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.operationId, expectedState: "queued", nextState: "running", now: NOW + 2
    });
    expect(started.status).toBe("updated");
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE workers SET infrastructure_state = 'version_pending', updated_at = ?
       WHERE id = ? AND infrastructure_state = 'resource_ready'
    `).bind(NOW + 2, worker.workerId).run();

    let calls = 0;
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls += 1;
      expect(init?.method ?? "GET").toBe("GET");
      return response(200, String(url).includes("/versions?")
        ? versionList(input.operationTag, input.requestFingerprint)
        : workerPayload(worker));
    };
    const envConfig = { DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher };
    const fresh = await reconcileCloudflareWorkerVersionOperation(envConfig, {
      operationId: input.operationId, checkedAt: NOW + 2 + 300_000 - 1
    });
    expect(fresh).toMatchObject({ status: "in_progress", operation: { state: "running" } });
    expect(calls).toBe(0);

    const recovered = await reconcileCloudflareWorkerVersionOperation(envConfig, {
      operationId: input.operationId, checkedAt: NOW + 2 + 300_000
    });
    expect(recovered).toMatchObject({
      status: "reconciled", versionId: VERSION_ID,
      operation: { state: "succeeded", remoteVersionId: VERSION_ID }
    });
    expect(calls).toBe(2);
  });


  it("does not overwrite a conflicting persisted version identity", async () => {
    const worker = await setupWorker();
    const { input, fingerprint } = await createUnknownOperation(worker);
    const conflictingVersionId = "897f6eca-6276-4993-bfeb-53cbbbba6f08";
    await env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE workers SET latest_uploaded_version_id = ?
       WHERE id = ? AND infrastructure_state = 'outcome_unknown'
    `).bind(conflictingVersionId, worker.workerId).run();

    const calls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      calls.push(init?.method ?? "GET");
      return response(200, String(url).includes("/versions?")
        ? versionList(input.operationTag, fingerprint)
        : workerPayload(worker));
    };
    const result = await reconcileCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB, tokenKeys: [TOKEN_KEY], fetcher
    }, { operationId: input.operationId, checkedAt: NOW + 30_000 });

    expect(result).toMatchObject({
      status: "reconciliation_required",
      code: "remote_version_identity_conflict",
      operation: { state: "reconciling" }
    });
    expect(calls).toEqual(["GET", "GET"]);
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT latest_uploaded_version_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{ latest_uploaded_version_id: string; infrastructure_state: string }>();
    expect(row).toEqual({
      latest_uploaded_version_id: conflictingVersionId,
      infrastructure_state: "outcome_unknown"
    });
  });


  it("prevents a stale version reconciliation from committing after its lease is reclaimed", async () => {
    const worker = await setupWorker();
    const { input, fingerprint } = await createUnknownOperation(worker);
    let releaseOldFetch!: () => void;
    let markOldFetchStarted!: () => void;
    const oldFetchStarted = new Promise<void>(resolve => { markOldFetchStarted = resolve; });
    const oldFetchGate = new Promise<void>(resolve => { releaseOldFetch = resolve; });

    const oldAttempt = reconcileCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (url) => {
        markOldFetchStarted();
        await oldFetchGate;
        return response(200, String(url).includes("/versions?")
          ? versionList(input.operationTag, fingerprint)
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

    const newAttempt = await reconcileCloudflareWorkerVersionOperation({
      DB: env.PRODUCTION_MIGRATION_DB,
      tokenKeys: [TOKEN_KEY],
      fetcher: async (url) => response(200, String(url).includes("/versions?")
        ? versionList(input.operationTag, fingerprint)
        : workerPayload(worker))
    }, { operationId: input.operationId, checkedAt: NOW + 6 * 60 * 1000 + 1 });
    expect(newAttempt.status).toBe("reconciled");

    releaseOldFetch();
    const staleResult = await oldAttempt;
    expect(staleResult).toMatchObject({
      status: "reconciliation_required",
      code: "version_identity_persistence_conflict"
    });

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT latest_uploaded_version_id, infrastructure_state
        FROM workers WHERE id = ?
    `).bind(worker.workerId).first<{
      latest_uploaded_version_id: string;
      infrastructure_state: string;
    }>();
    expect(row).toEqual({
      latest_uploaded_version_id: VERSION_ID,
      infrastructure_state: "version_ready"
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
