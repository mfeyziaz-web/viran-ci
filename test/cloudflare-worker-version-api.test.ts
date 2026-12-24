import { describe, expect, it } from "vitest";
import {
  createCloudflareWorkerVersion,
  reconcileCloudflareWorkerVersion,
  type CloudflareWorkerVersionModule
} from "../src/services/cloudflare-worker-version-api";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-cloudflare-api-token";
const VIRAN_ACCOUNT_ID = "cf_account_12345678";
const WORKER_NAME = "viran-edge";
const WORKER_ID = "immutable-cloudflare-worker-id";
const OWNERSHIP_TAG = "viran-managed-v1:cf_account_12345678";
const OPERATION_TAG = "viran-op-000123";
const API_BASE = "https://api.cloudflare.com/client/v4";

const modules: CloudflareWorkerVersionModule[] = [{
  name: "index.js",
  contentType: "application/javascript+module",
  contentBase64: "ZXhwb3J0IGRlZmF1bHQgewogIGZldGNoKCkgewogICAgcmV0dXJuIG5ldyBSZXNwb25zZSgnb2snKTsKICB9Cn0="
}];

const input = {
  cloudflareAccountId: ACCOUNT_ID,
  apiToken: TOKEN,
  workerName: WORKER_NAME,
  workerId: WORKER_ID,
  viranAccountId: VIRAN_ACCOUNT_ID,
  operationTag: OPERATION_TAG,
  mainModule: "index.js",
  modules
};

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
      id: WORKER_ID,
      name: WORKER_NAME,
      created_on: "2026-12-09T00:00:00Z",
      updated_on: "2026-12-09T00:00:00Z",
      deployed_on: null,
      tags,
      subdomain: { enabled: false, previews_enabled: false }
    }
  };
}

function versionList(
  tag?: string,
  message?: string
) {
  return {
    success: true,
    result: tag ? [{
      id: "497f6eca-6276-4993-bfeb-53cbbbba6f08",
      number: 1,
      created_on: "2026-12-09T00:01:00Z",
      annotations: {
        "workers/tag": tag,
        "workers/message": message
      }
    }] : [],
    result_info: { page: 1, per_page: 100, total_pages: 1, count: tag ? 1 : 0, total_count: tag ? 1 : 0 }
  };
}

async function expectedFingerprint(): Promise<string> {
  const canonical = JSON.stringify({
    mainModule: "index.js",
    modules: [{
      name: "index.js",
      contentType: "application/javascript+module",
      contentBase64: modules[0].contentBase64
    }]
  });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical)
  );
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

describe("Cloudflare Worker Version upload", () => {
  it.each([["null", null], ["undefined", undefined], ["array", []]])(
    "rejects malformed version input (%s) before any API request",
    async (_label, malformed) => {
      let calls = 0;
      const fetcher: CloudflareApiFetch = async () => {
        calls += 1;
        return response(200, workerResult());
      };
      await expect(createCloudflareWorkerVersion(
        malformed as unknown as Parameters<typeof createCloudflareWorkerVersion>[0],
        fetcher
      )).resolves.toEqual({
        ok: false,
        code: "invalid_version_input"
      });
      await expect(reconcileCloudflareWorkerVersion(
        malformed as unknown as Parameters<typeof reconcileCloudflareWorkerVersion>[0],
        fetcher
      )).resolves.toEqual({
        ok: false,
        code: "invalid_version_input"
      });
      expect(calls).toBe(0);
    }
  );

  it("uploads the first version for an undeployed Worker resource without creating a deployment", async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const message = `VIRAN managed version sha256:${await expectedFingerprint()}`;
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

      if (method === "GET" && calls.length === 1) return response(200, workerResult());
      if (method === "GET" && calls.length === 2) return response(200, versionList());
      if (method === "POST") {
        return response(200, {
          success: true,
          result: { id: "497f6eca-6276-4993-bfeb-53cbbbba6f08", number: 1 }
        });
      }
      return response(200, versionList(OPERATION_TAG, message));
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "created",
        version: {
          id: "497f6eca-6276-4993-bfeb-53cbbbba6f08",
          number: 1,
          tag: OPERATION_TAG
        }
      }
    });

    expect(calls.map(call => call.method)).toEqual(["GET", "GET", "POST", "GET"]);
    expect(calls[2].url).toBe(
      `${API_BASE}/accounts/${ACCOUNT_ID}/workers/workers/${WORKER_ID}/versions?deploy=false`
    );
    expect(calls[2].body).toMatchObject({
      main_module: "index.js",
      modules: [{
        name: "index.js",
        content_type: "application/javascript+module",
        content_base64: modules[0].contentBase64
      }],
      annotations: {
        "workers/tag": OPERATION_TAG,
        "workers/message": message,
        "workers/triggered_by": "viran-infrastructure-provider"
      }
    });
  });

  it("does not fall back to Script Upload when the first Version endpoint rejects the request", async () => {
    const methods: string[] = [];
    const urls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const urlText = String(url);
      methods.push(method);
      urls.push(urlText);
      if (methods.length === 1) return response(200, workerResult());
      if (methods.length === 2) return response(200, versionList());
      return response(404, { success: false, errors: [{ code: 10007, message: "Worker not found" }] });
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_not_found"
    });
    expect(methods).toEqual(["GET", "GET", "POST"]);
    expect(urls[2]).toContain("/workers/workers/");
    expect(urls[2]).toContain("/versions?deploy=false");
    expect(urls.some(url => url.includes("/workers/scripts/"))).toBe(false);
  });

  it("fails closed when the same operation tag appears on multiple versions", async () => {
    const message = `VIRAN managed version sha256:${await expectedFingerprint()}`;
    let calls = 0;
    const duplicateVersions = {
      success: true,
      result: [
        {
          id: "497f6eca-6276-4993-bfeb-53cbbbba6f08",
          number: 1,
          created_on: "2026-12-09T00:01:00Z",
          annotations: { "workers/tag": OPERATION_TAG, "workers/message": message }
        },
        {
          id: "597f6eca-6276-4993-bfeb-53cbbbba6f08",
          number: 2,
          created_on: "2026-12-09T00:02:00Z",
          annotations: { "workers/tag": OPERATION_TAG, "workers/message": message }
        }
      ],
      result_info: { page: 1, per_page: 100, total_pages: 1, count: 2, total_count: 2 }
    };
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      if (calls === 1) return response(200, workerResult());
      return response(200, duplicateVersions);
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "version_tag_conflict"
    });
    expect(calls).toBe(2);
  });

  it("returns an existing matching version without another POST", async () => {
    const message = `VIRAN managed version sha256:${await expectedFingerprint()}`;
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 1) return response(200, workerResult());
      return response(200, versionList(OPERATION_TAG, message));
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "already_uploaded" }
    });
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("searches every versions page before deciding an operation tag is absent", async () => {
    const message = `VIRAN managed version sha256:${await expectedFingerprint()}`;
    const urls: string[] = [];
    let posts = 0;
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const urlText = String(url);
      urls.push(urlText);
      if (urls.length === 1) return response(200, workerResult());
      if (method === "POST") {
        posts += 1;
        return response(500, { success: false });
      }
      if (urlText.includes("?page=1&")) {
        return response(200, {
          success: true,
          result: [],
          result_info: { page: 1, per_page: 100, total_pages: 2, count: 0, total_count: 1 }
        });
      }
      return response(200, {
        ...versionList(OPERATION_TAG, message),
        result_info: { page: 2, per_page: 100, total_pages: 2, count: 1, total_count: 1 }
      });
    };

    const result = await createCloudflareWorkerVersion(input, fetcher);
    expect(result).toEqual({
      ok: true,
      value: expect.objectContaining({ status: "already_uploaded" })
    });
    expect(urls.some(url => url.includes("page=2&per_page=100"))).toBe(true);
    expect(posts).toBe(0);
  });

  it("rejects reuse of an operation tag for different module content", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 1) return response(200, workerResult());
      return response(200, versionList(OPERATION_TAG, "different fingerprint"));
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "version_tag_conflict"
    });
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("reconciles an ambiguous POST by reading the version tag", async () => {
    const message = `VIRAN managed version sha256:${await expectedFingerprint()}`;
    let calls = 0;
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      calls += 1;
      if (calls === 1) return response(200, workerResult());
      if (calls === 2) return response(200, versionList());
      if (init?.method === "POST") throw new Error("connection lost after upload");
      return response(200, versionList(OPERATION_TAG, message));
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "reconciled" }
    });
    expect(calls).toBe(4);
  });

  it("does not blindly retry when the outcome remains unknown", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (methods.length === 1) return response(200, workerResult());
      if (method === "POST") throw new Error("network timeout");
      return response(200, versionList());
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "version_outcome_unknown"
    });
    expect(methods).toEqual(["GET", "GET", "POST", "GET"]);
    expect(methods.filter(method => method === "POST")).toHaveLength(1);
  });

  it("rejects a Worker without the matching VIRAN ownership marker", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, workerResult(["foreign-owner"]));
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_name_conflict"
    });
    expect(calls).toBe(1);
  });

  it("maps API permission errors without leaking token details", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      calls += 1;
      if (calls === 1) return response(200, workerResult());
      if (calls === 2) return response(200, versionList());
      return response(403, { success: false, errors: [{ message: TOKEN }] });
    };

    const result = await createCloudflareWorkerVersion(input, fetcher);
    expect(result).toEqual({ ok: false, code: "insufficient_permissions" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(calls).toBe(3);
  });

  it("rejects invalid module sets before any API request", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, workerResult());
    };

    await expect(createCloudflareWorkerVersion({
      ...input,
      modules: [{ ...modules[0], contentBase64: "not-base64!" }]
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_version_input"
    });
    await expect(createCloudflareWorkerVersion({
      ...input,
      mainModule: "missing.js"
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_version_input"
    });
    expect(calls).toBe(0);
  });

  it("rejects a mismatched Worker resource ID before listing or uploading versions", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, {
        ...workerResult(),
        result: { ...workerResult().result, id: "different-worker-id" }
      });
    };

    await expect(createCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_name_conflict"
    });
    expect(calls).toBe(1);
  });
});
