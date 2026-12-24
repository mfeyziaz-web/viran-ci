import { describe, expect, it } from "vitest";
import {
  deployCloudflareWorkerVersion,
  reconcileCloudflareWorkerDeployment
} from "../src/services/cloudflare-worker-deployment-api";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-cloudflare-api-token";
const VIRAN_ACCOUNT_ID = "cf_account_12345678";
const WORKER_NAME = "viran-edge";
const WORKER_ID = "immutable-cloudflare-worker-id";
const VERSION_ID = "497f6eca-6276-4993-bfeb-53cbbbba6f08";
const DEPLOYMENT_ID = "597f6eca-6276-4993-bfeb-53cbbbba6f09";
const OPERATION_TAG = "viran-deploy-000123";
const MARKER = `VIRAN deployment operation:${OPERATION_TAG}`;
const API_BASE = "https://api.cloudflare.com/client/v4";

const input = {
  cloudflareAccountId: ACCOUNT_ID,
  apiToken: TOKEN,
  workerName: WORKER_NAME,
  workerId: WORKER_ID,
  viranAccountId: VIRAN_ACCOUNT_ID,
  versionId: VERSION_ID,
  operationTag: OPERATION_TAG
};

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function workerResult() {
  return {
    success: true,
    result: {
      id: WORKER_ID,
      name: WORKER_NAME,
      created_on: "2026-12-09T00:00:00Z",
      updated_on: "2026-12-09T00:00:00Z",
      deployed_on: null,
      tags: [`viran-managed-v1:${VIRAN_ACCOUNT_ID}`],
      subdomain: { enabled: false, previews_enabled: false }
    }
  };
}

function deploymentList(
  marker?: string,
  versionId = VERSION_ID,
  totalPages = 1
) {
  return {
    success: true,
    result: {
      deployments: marker ? [{
        id: DEPLOYMENT_ID,
        created_on: "2026-12-10T00:01:00Z",
        annotations: { "workers/message": marker },
        strategy: "percentage",
        versions: [{ version_id: versionId, percentage: 100 }]
      }] : []
    },
    result_info: {
      page: 1,
      per_page: 100,
      total_pages: totalPages,
      count: marker ? 1 : 0,
      total_count: marker ? 1 : 0
    }
  };
}

describe("Cloudflare Worker deployment", () => {
  it.each([["null", null], ["undefined", undefined], ["array", []]])(
    "rejects malformed deployment input (%s) before any API request",
    async (_label, malformed) => {
      let calls = 0;
      const fetcher: CloudflareApiFetch = async () => {
        calls += 1;
        return response(200, workerResult());
      };
      const invalid = malformed as unknown as Parameters<typeof deployCloudflareWorkerVersion>[0];

      await expect(deployCloudflareWorkerVersion(invalid, fetcher)).resolves.toEqual({
        ok: false,
        code: "invalid_deployment_input"
      });
      await expect(reconcileCloudflareWorkerDeployment(
        malformed as unknown as Parameters<typeof reconcileCloudflareWorkerDeployment>[0],
        fetcher
      )).resolves.toEqual({
        ok: false,
        code: "invalid_deployment_input"
      });
      expect(calls).toBe(0);
    }
  );

  it("creates a 100% deployment for one version and reconciles it from history", async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    let deploymentCreated = false;
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const entry: { method: string; url: string; body?: Record<string, unknown> } = {
        method, url: String(url)
      };
      if (typeof init?.body === "string") {
        entry.body = JSON.parse(init.body) as Record<string, unknown>;
      }
      calls.push(entry);
      if (calls.length === 1) return response(200, workerResult());
      if (method === "POST") {
        deploymentCreated = true;
        return response(200, { success: true, result: { id: DEPLOYMENT_ID } });
      }
      return response(200, deploymentList(deploymentCreated ? MARKER : undefined));
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "created",
        deployment: {
          id: DEPLOYMENT_ID,
          versionId: VERSION_ID,
          percentage: 100,
          operationMarker: MARKER
        }
      }
    });
    expect(calls.map(call => call.method)).toEqual(["GET", "GET", "POST", "GET"]);
    expect(calls[2].url).toBe(
      `${API_BASE}/accounts/${ACCOUNT_ID}/workers/scripts/${WORKER_NAME}/deployments`
    );
    expect(calls[2].body).toEqual({
      strategy: "percentage",
      versions: [{ percentage: 100, version_id: VERSION_ID }],
      annotations: { "workers/message": MARKER }
    });
    expect(calls[2].url).not.toContain("force=true");
  });

  it("returns an existing matching deployment without another POST", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 1) return response(200, workerResult());
      return response(200, deploymentList(MARKER));
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "already_deployed" }
    });
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("reconciles an ambiguous POST by finding the unique deployment marker", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (methods.length === 1) return response(200, workerResult());
      if (method === "POST") throw new Error("connection lost after deployment");
      if (methods.length === 2) return response(200, deploymentList());
      return response(200, deploymentList(MARKER));
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "reconciled" }
    });
    expect(methods).toEqual(["GET", "GET", "POST", "GET"]);
  });

  it("does not blindly retry when the deployment outcome remains unknown", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (methods.length === 1) return response(200, workerResult());
      if (method === "POST") throw new Error("network timeout");
      return response(200, deploymentList());
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "deployment_outcome_unknown"
    });
    expect(methods).toEqual(["GET", "GET", "POST", "GET"]);
    expect(methods.filter(method => method === "POST")).toHaveLength(1);
  });

  it("rejects an operation marker already used for a different version", async () => {
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      if ((init?.method ?? "GET") === "GET" && !String(_url).includes("/deployments")) {
        return response(200, workerResult());
      }
      return response(200, deploymentList(MARKER, "697f6eca-6276-4993-bfeb-53cbbbba6f10"));
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "deployment_version_conflict"
    });
  });

  it("searches every deployment page before creating a new deployment", async () => {
    const urls: string[] = [];
    const fetcher: CloudflareApiFetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const urlText = String(url);
      urls.push(urlText);
      if (urls.length === 1) return response(200, workerResult());
      if (method === "POST") return response(500, { success: false });
      if (urlText.includes("?page=1&")) {
        return response(200, {
          ...deploymentList(),
          result_info: { page: 1, per_page: 100, total_pages: 2, count: 0, total_count: 1 }
        });
      }
      return response(200, {
        ...deploymentList(MARKER),
        result_info: { page: 2, per_page: 100, total_pages: 2, count: 1, total_count: 1 }
      });
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: { status: "already_deployed" }
    });
    expect(urls.some(url => url.includes("page=2&per_page=100"))).toBe(true);
    expect(urls.some(url => url.includes("/deployments?") && url.includes("page=1"))).toBe(true);
    expect(urls.some(url => url.includes("POST"))).toBe(false);
  });

  it("rejects a Worker without the matching VIRAN ownership marker", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, {
        ...workerResult(),
        result: { ...workerResult().result, tags: ["foreign-owner"] }
      });
    };

    await expect(deployCloudflareWorkerVersion(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_name_conflict"
    });
    expect(calls).toBe(1);
  });

  it("rejects invalid version IDs before any API request", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, workerResult());
    };

    await expect(deployCloudflareWorkerVersion({
      ...input,
      versionId: "not-a-uuid"
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_version_id"
    });
    expect(calls).toBe(0);
  });

  it("maps permission failures without exposing provider details", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      calls += 1;
      if (calls === 1) return response(200, workerResult());
      if (init?.method === "POST") {
        return response(403, { success: false, errors: [{ message: TOKEN }] });
      }
      return response(200, deploymentList());
    };

    const result = await deployCloudflareWorkerVersion(input, fetcher);
    expect(result).toEqual({ ok: false, code: "insufficient_permissions" });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(calls).toBe(3);
  });
});


describe("Cloudflare Worker deployment read-only reconciliation", () => {
  it("finds a matching deployment without issuing any mutation", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 1) return response(200, workerResult());
      return response(200, deploymentList(MARKER));
    };

    await expect(reconcileCloudflareWorkerDeployment(input, fetcher)).resolves.toMatchObject({
      ok: true,
      value: {
        status: "found",
        deployment: {
          id: DEPLOYMENT_ID,
          versionId: VERSION_ID,
          percentage: 100,
          operationMarker: MARKER
        }
      }
    });
    expect(methods).toEqual(["GET", "GET"]);
    expect(methods).not.toContain("POST");
  });

  it("returns not_found without creating a deployment when the marker is absent", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 1) return response(200, workerResult());
      return response(200, deploymentList());
    };

    await expect(reconcileCloudflareWorkerDeployment(input, fetcher)).resolves.toEqual({
      ok: true,
      value: { status: "not_found" }
    });
    expect(methods).toEqual(["GET", "GET"]);
    expect(methods).not.toContain("POST");
  });

  it("fails closed when the marker belongs to a different version", async () => {
    const methods: string[] = [];
    const fetcher: CloudflareApiFetch = async (_url, init) => {
      methods.push(init?.method ?? "GET");
      if (methods.length === 1) return response(200, workerResult());
      return response(200, deploymentList(
        MARKER,
        "697f6eca-6276-4993-bfeb-53cbbbba6f10"
      ));
    };

    await expect(reconcileCloudflareWorkerDeployment(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "deployment_version_conflict"
    });
    expect(methods).toEqual(["GET", "GET"]);
    expect(methods).not.toContain("POST");
  });

  it("does not reconcile a Worker that is not owned by this VIRAN account", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, {
        ...workerResult(),
        result: { ...workerResult().result, tags: ["foreign-owner"] }
      });
    };

    await expect(reconcileCloudflareWorkerDeployment(input, fetcher)).resolves.toEqual({
      ok: false,
      code: "worker_name_conflict"
    });
    expect(calls).toBe(1);
  });
});
