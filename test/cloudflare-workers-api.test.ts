import { describe, expect, it } from "vitest";
import {
  getCloudflareWorkerScript,
  getCloudflareWorkerSubdomainState,
  getCloudflareWorkersAccountSubdomain,
  listCloudflareWorkerScripts,
  verifyCloudflareWorkersAccountAccess,
  type CloudflareApiFetch
} from "../src/services/cloudflare-workers-api";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-cloudflare-api-token";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("read-only Cloudflare Workers account access check", () => {
  it("verifies access to the exact account without requiring existing Workers", async () => {
    let requestedUrl = "";
    let authorization = "";
    const fetcher: CloudflareApiFetch = async (input, init) => {
      requestedUrl = String(input);
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return response(200, { success: true, errors: [], messages: [], result: [] });
    };

    await expect(verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({ authorized: true });

    expect(requestedUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers?per_page=1`
    );
    expect(authorization).toBe(`Bearer ${TOKEN}`);
  });

  it.each([
    [401, "token_unauthorized"],
    [403, "insufficient_permissions"],
    [404, "account_not_accessible"],
    [429, "rate_limited"],
    [500, "cloudflare_api_unavailable"]
  ] as const)("maps HTTP %s to a safe error code", async (status, code) => {
    const fetcher: CloudflareApiFetch = async () => response(status, {
      success: false,
      errors: [{ code: 1000, message: "sensitive provider detail" }],
      result: null
    });

    await expect(verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({ authorized: false, code });
  });

  it("rejects malformed account IDs and API tokens before network access", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, { success: true, result: [] });
    };

    await expect(verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: "not-an-account-id",
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({
      authorized: false,
      code: "invalid_account_id"
    });

    await expect(verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: " token "
    }, fetcher)).resolves.toEqual({
      authorized: false,
      code: "invalid_api_token"
    });
    expect(calls).toBe(0);
  });

  it.each([["null", null], ["undefined", undefined], ["array", []]])(
    "rejects a non-object account access input (%s) without throwing or making a request",
    async (_label, input) => {
      let calls = 0;
      const fetcher: CloudflareApiFetch = async () => {
        calls += 1;
        return response(200, { success: true, result: [] });
      };

      await expect(verifyCloudflareWorkersAccountAccess(
        input as unknown as Parameters<typeof verifyCloudflareWorkersAccountAccess>[0],
        fetcher
      )).resolves.toEqual({ authorized: false, code: "invalid_account_id" });
      expect(calls).toBe(0);
    }
  );

  it("does not expose provider response bodies or tokens in errors", async () => {
    const fetcher: CloudflareApiFetch = async () => response(403, {
      success: false,
      errors: [{ code: 1000, message: TOKEN }]
    });

    const result = await verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, fetcher);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain("1000");
  });

  it("fails closed for network errors and malformed success envelopes", async () => {
    const networkFailure: CloudflareApiFetch = async () => {
      throw new Error("provider error must not escape");
    };
    await expect(verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, networkFailure)).resolves.toEqual({
      authorized: false,
      code: "cloudflare_api_unavailable"
    });

    const invalidPayload: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: {}
    });
    await expect(verifyCloudflareWorkersAccountAccess({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, invalidPayload)).resolves.toEqual({
      authorized: false,
      code: "invalid_cloudflare_api_response"
    });
  });
});


describe("read-only Cloudflare Worker inspection", () => {
  it("lists Worker names without mutating the account", async () => {
    let requestedUrl = "";
    let method = "";
    const fetcher: CloudflareApiFetch = async (input, init) => {
      requestedUrl = String(input);
      method = init?.method ?? "";
      return response(200, {
        success: true,
        result: [
          { id: "viran-edge-01", created_on: "2026-12-01T00:00:00Z" },
          { id: "viran_edge_02" }
        ]
      });
    };

    await expect(listCloudflareWorkerScripts({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({
      ok: true,
      value: [
        { id: "viran-edge-01", createdOn: "2026-12-01T00:00:00Z" },
        { id: "viran_edge_02" }
      ]
    });
    expect(requestedUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts`
    );
    expect(method).toBe("GET");
  });

  it("reads workers.dev state and never enables it", async () => {
    let method = "";
    let requestedUrl = "";
    const fetcher: CloudflareApiFetch = async (input, init) => {
      requestedUrl = String(input);
      method = init?.method ?? "";
      return response(200, {
        success: true,
        result: { enabled: false, previews_enabled: false }
      });
    };

    await expect(getCloudflareWorkerSubdomainState({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({
      ok: true,
      value: { enabled: false, previewsEnabled: false }
    });
    expect(requestedUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/viran-edge/subdomain`
    );
    expect(method).toBe("GET");
  });

  it("rejects malformed inputs before making requests", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, { success: true, result: [] });
    };

    await expect(listCloudflareWorkerScripts({
      cloudflareAccountId: "bad",
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_account_id" });

    await expect(getCloudflareWorkerSubdomainState({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "../other",
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_worker_name" });
    expect(calls).toBe(0);
  });



  it.each([["null", null], ["undefined", undefined], ["array", []]])(
    "rejects malformed top-level read-only Worker inputs (%s) before network access",
    async (_label, malformed) => {
      let calls = 0;
      const fetcher: CloudflareApiFetch = async () => {
        calls += 1;
        return response(200, { success: true, result: [] });
      };

      await expect(listCloudflareWorkerScripts(
        malformed as unknown as Parameters<typeof listCloudflareWorkerScripts>[0],
        fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_account_id" });
      await expect(getCloudflareWorkerSubdomainState(
        malformed as unknown as Parameters<typeof getCloudflareWorkerSubdomainState>[0],
        fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_account_id" });
      await expect(getCloudflareWorkerScript(
        malformed as unknown as Parameters<typeof getCloudflareWorkerScript>[0],
        fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_account_id" });
      await expect(getCloudflareWorkersAccountSubdomain(
        malformed as unknown as Parameters<typeof getCloudflareWorkersAccountSubdomain>[0],
        fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_account_id" });
      expect(calls).toBe(0);
    }
  );

  it("reads the exact Worker resource and returns its real workers.dev URL", async () => {
    let requestedUrl = "";
    const fetcher: CloudflareApiFetch = async (input, init) => {
      requestedUrl = String(input);
      expect(init?.method).toBe("GET");
      return response(200, {
        success: true,
        result: {
          id: "immutable-worker-id",
          name: "viran-edge",
          created_on: "2026-12-01T00:00:00Z",
          updated_on: "2026-12-08T00:00:00Z",
          deployed_on: null,
          tags: ["viran-managed-v1:cf_account_test"],
          subdomain: {
            enabled: false,
            previews_enabled: false,
            url: "https://viran-edge.example.workers.dev",
            preview_url_suffix: "-viran-edge.example.workers.dev"
          }
        }
      });
    };

    await expect(getCloudflareWorkerScript({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({
      ok: true,
      value: {
        id: "viran-edge",
        workerId: "immutable-worker-id",
        createdOn: "2026-12-01T00:00:00Z",
        updatedOn: "2026-12-08T00:00:00Z",
        deployedOn: null,
        tags: ["viran-managed-v1:cf_account_test"],
        subdomain: {
          enabled: false,
          previewsEnabled: false,
          url: "https://viran-edge.example.workers.dev",
          previewUrlSuffix: "-viran-edge.example.workers.dev"
        }
      }
    });
    expect(requestedUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/workers/viran-edge`
    );
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", "   "],
    ["surrounding whitespace", " remote-worker-id "],
    ["control characters", "remote\nworker-id"],
    ["overlong", "x".repeat(129)]
  ])("rejects %s Cloudflare Worker resource IDs", async (_case, remoteWorkerId) => {
    const malformedId: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: {
        id: remoteWorkerId,
        name: "viran-edge",
        created_on: "2026-12-01T00:00:00Z",
        updated_on: "2026-12-08T00:00:00Z",
        deployed_on: null,
        tags: ["viran-managed-v1:cf_account_test"],
        subdomain: { enabled: false, previews_enabled: false }
      }
    });

    await expect(getCloudflareWorkerScript({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, malformedId)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });
  });

  it("fails closed when the Worker record is mismatched or its endpoint is malformed", async () => {
    const mismatched: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: {
        id: "immutable-worker-id",
        name: "another-worker",
        created_on: "2026-12-01T00:00:00Z",
        updated_on: "2026-12-08T00:00:00Z",
        tags: [],
        subdomain: { enabled: false, previews_enabled: false }
      }
    });
    await expect(getCloudflareWorkerScript({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, mismatched)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });

    const unsafeUrl: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: {
        id: "immutable-worker-id",
        name: "viran-edge",
        created_on: "2026-12-01T00:00:00Z",
        updated_on: "2026-12-08T00:00:00Z",
        tags: [],
        subdomain: {
          enabled: true,
          previews_enabled: false,
          url: "http://not-tls.example/path"
        }
      }
    });
    await expect(getCloudflareWorkerScript({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, unsafeUrl)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });

    const unsafePort: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: {
        id: "immutable-worker-id",
        name: "viran-edge",
        created_on: "2026-12-01T00:00:00Z",
        updated_on: "2026-12-08T00:00:00Z",
        tags: [],
        subdomain: {
          enabled: true,
          previews_enabled: false,
          url: "https://viran-edge.example.workers.dev:8443"
        }
      }
    });
    await expect(getCloudflareWorkerScript({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, unsafePort)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });
  });

  it("fails closed for missing scripts, permission errors, and malformed payloads", async () => {
    const notFound: CloudflareApiFetch = async () => response(404, {
      success: false,
      errors: [{ message: "provider detail" }]
    });
    await expect(getCloudflareWorkerSubdomainState({
      cloudflareAccountId: ACCOUNT_ID,
      workerName: "viran-edge",
      apiToken: TOKEN
    }, notFound)).resolves.toEqual({ ok: false, code: "worker_not_found" });

    const forbidden: CloudflareApiFetch = async () => response(403, {
      success: false,
      errors: [{ message: TOKEN }]
    });
    const denied = await listCloudflareWorkerScripts({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, forbidden);
    expect(denied).toEqual({ ok: false, code: "insufficient_permissions" });
    expect(JSON.stringify(denied)).not.toContain(TOKEN);

    const malformed: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: [{ id: "../invalid" }]
    });
    await expect(listCloudflareWorkerScripts({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, malformed)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });
  });
});


describe("read-only Cloudflare Workers account subdomain lookup", () => {
  it("reads the existing account subdomain without creating one", async () => {
    let requestedUrl = "";
    let method = "";
    const fetcher: CloudflareApiFetch = async (input, init) => {
      requestedUrl = String(input);
      method = init?.method ?? "";
      return response(200, {
        success: true,
        result: { subdomain: "viran-account" }
      });
    };

    await expect(getCloudflareWorkersAccountSubdomain({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, fetcher)).resolves.toEqual({
      ok: true,
      value: { subdomain: "viran-account" }
    });
    expect(requestedUrl).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`
    );
    expect(method).toBe("GET");
  });

  it("rejects malformed or absent account subdomain values", async () => {
    const malformed: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: { subdomain: "https://evil.example" }
    });
    await expect(getCloudflareWorkersAccountSubdomain({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, malformed)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });

    const missing: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: { subdomain: null }
    });
    await expect(getCloudflareWorkersAccountSubdomain({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN
    }, missing)).resolves.toEqual({
      ok: false,
      code: "invalid_cloudflare_api_response"
    });
  });
});
