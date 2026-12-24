import { describe, expect, it } from "vitest";
import {
  cloudflareWorkerOwnershipTag,
  ensureCloudflareWorkerResource,
  reconcileCloudflareWorkerResource
} from "../src/services/cloudflare-worker-infrastructure-api";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-cloudflare-api-token";
const VIRAN_ACCOUNT_ID = "cf_account_12345678";
const WORKER_NAME = "viran-edge";
const OWNERSHIP_TAG = "viran-managed-v1:cf_account_12345678";
const API_BASE = "https://api.cloudflare.com/client/v4";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function workerResult(tags: string[] = [OWNERSHIP_TAG]) {
  return {
    success: true,
    result: {
      id: "immutable-cloudflare-worker-id",
      name: WORKER_NAME,
      created_on: "2026-12-09T00:00:00Z",
      updated_on: "2026-12-09T00:00:00Z",
      deployed_on: null,
      tags,
      subdomain: {
        enabled: false,
        previews_enabled: false,
        url: "https://viran-edge.example.workers.dev"
      }
    }
  };
}

const input = {
  cloudflareAccountId: ACCOUNT_ID,
  apiToken: TOKEN,
  workerName: WORKER_NAME,
  viranAccountId: VIRAN_ACCOUNT_ID
};

describe("Cloudflare Worker resource creation", () => {
  it("uses a stable, validated ownership marker", () => {
    expect(cloudflareWorkerOwnershipTag(VIRAN_ACCOUNT_ID)).toBe(OWNERSHIP_TAG);
    expect(() => cloudflareWorkerOwnershipTag("../foreign")).toThrow(
      "invalid_viran_account_id"
    );
  });

  it("creates only a disabled Worker resource and verifies it with a follow-up GET", async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const entry: { method: string; url: string; body?: Record<string, unknown> } = {
        method,
        url: String(url)
      };
      if (typeof init?.body === "string") {
        entry.body = JSON.parse(init.body) as Record<string, unknown>;
      }
      calls.push(entry);

      if (method === "GET" && calls.length === 1) {
        return response(404, { success: false, errors: [] });
      }
      if (method === "POST") {
        return response(200, { success: true, result: { name: WORKER_NAME } });
      }
      return response(200, workerResult());
    };

    await expect(ensureCloudflareWorkerResource(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "created",
        worker: {
          id: WORKER_NAME,
          workerId: "immutable-cloudflare-worker-id",
          tags: [OWNERSHIP_TAG],
          subdomain: { enabled: false, previewsEnabled: false }
        }
      }
    });

    expect(calls.map(call => call.method)).toEqual(["GET", "POST", "GET"]);
    expect(calls[1].url).toBe(
      `${API_BASE}/accounts/${ACCOUNT_ID}/workers/workers`
    );
    expect(calls[1].body).toEqual({
      name: WORKER_NAME,
      tags: [OWNERSHIP_TAG],
      subdomain: { enabled: false, previews_enabled: false },
      observability: { enabled: false },
      logpush: false
    });
  });

  it("returns an existing VIRAN-managed Worker without another POST", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return response(200, workerResult());
    };

    await expect(ensureCloudflareWorkerResource(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "already_managed" }
    });
    expect(methods).toEqual(["GET"]);
  });

  it("never adopts or overwrites an existing unowned Worker with the same name", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, workerResult(["another-system"]));
    };

    await expect(ensureCloudflareWorkerResource(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_name_conflict"
    });
    expect(calls).toBe(1);
  });

  it("reconciles a timeout-after-create by reading the ownership marker", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (methods.length === 1) return response(404, { success: false });
      if (method === "POST") throw new Error("connection lost after remote create");
      return response(200, workerResult());
    };

    await expect(ensureCloudflareWorkerResource(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "reconciled" }
    });
    expect(methods).toEqual(["GET", "POST", "GET"]);
  });

  it("does not blindly retry when the POST outcome is unknown and GET still finds no Worker", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "POST") throw new Error("network timeout");
      return response(404, { success: false });
    };

    await expect(ensureCloudflareWorkerResource(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "creation_outcome_unknown"
    });
    expect(methods).toEqual(["GET", "POST", "GET"]);
    expect(methods.filter(method => method === "POST")).toHaveLength(1);
  });

  it("reconciles a duplicate-create conflict instead of overwriting", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      calls += 1;
      if (calls === 1) return response(404, { success: false });
      if (init?.method === "POST") return response(409, { success: false });
      return response(200, workerResult());
    };

    await expect(ensureCloudflareWorkerResource(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "reconciled" }
    });
    expect(calls).toBe(3);
  });

  it("maps permission failures without exposing provider details", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      calls += 1;
      if (init?.method === "POST") {
        return response(403, {
          success: false,
          errors: [{ message: TOKEN }]
        });
      }
      return response(404, { success: false });
    };

    const result = await ensureCloudflareWorkerResource(input, fetcher);
    expect(result).toEqual({ ok: false, code: "insufficient_permissions" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(calls).toBe(2);
  });

  it("rejects malformed inputs before any API request", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(404, { success: false });
    };

    await expect(ensureCloudflareWorkerResource({
      ...input,
      workerName: "../foreign"
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_worker_name"
    });
    await expect(ensureCloudflareWorkerResource({
      ...input,
      viranAccountId: "bad/account"
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_viran_account_id"
    });
    for (const malformed of [null, undefined, []]) {
      await expect(ensureCloudflareWorkerResource(
        malformed as unknown as typeof input, fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_input" });
    }
    for (const malformed of [null, undefined, []]) {
      await expect(reconcileCloudflareWorkerResource(
        malformed as unknown as typeof input, fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_input" });
    }
    expect(calls).toBe(0);
  });
});


describe("Cloudflare Worker resource read-only reconciliation", () => {
  it("finds a VIRAN-owned Worker using GET only", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return response(200, workerResult());
    };

    await expect(reconcileCloudflareWorkerResource(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "found",
        worker: { workerId: "immutable-cloudflare-worker-id", tags: [OWNERSHIP_TAG] }
      }
    });
    expect(methods).toEqual(["GET"]);
  });

  it("reports not_found without attempting to create the Worker", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return response(404, { success: false, errors: [] });
    };

    await expect(reconcileCloudflareWorkerResource(input, fetcher)).resolves.toEqual({
      ok: true,
      value: { status: "not_found" }
    });
    expect(methods).toEqual(["GET"]);
  });

  it("fails closed when a same-name Worker is not VIRAN-owned", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return response(200, workerResult(["foreign-owner"]));
    };

    await expect(reconcileCloudflareWorkerResource(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_name_conflict"
    });
    expect(methods).toEqual(["GET"]);
  });

  it("rejects malformed tokens before a read request", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, workerResult());
    };

    await expect(reconcileCloudflareWorkerResource({
      ...input,
      apiToken: "token with spaces"
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_api_token"
    });
    expect(calls).toBe(0);
  });
});
