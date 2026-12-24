import { describe, expect, it } from "vitest";
import {
  addCloudflareDataPlaneRuntimeSecret,
  deleteCloudflareDataPlaneRuntimeSecret,
  inspectCloudflareDataPlaneRuntimeSecret,
  listCloudflareDataPlaneRuntimeSecrets
} from "../src/services/cloudflare-worker-data-plane-runtime-secret-api";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-cloudflare-api-token";
const WORKER_NAME = "viran-edge";
const BINDING_NAME = "VIRAN_DP_PROVISIONER_PUBLIC_KEY";
const SECRET_TEXT = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const API_BASE = "https://api.cloudflare.com/client/v4";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function successResult(name = BINDING_NAME) {
  return {
    success: true,
    errors: [],
    messages: [],
    result: { name, type: "secret_text" }
  };
}

describe("Cloudflare Data Plane runtime secret binding API", () => {
  it("adds a VIRAN-prefixed secret_text binding without returning its value", async () => {
    let requestUrl = "";
    let requestMethod = "";
    let requestBody: Record<string, unknown> | null = null;
    let authorization = "";
    let redirect = "";
    const fetcher: CloudflareApiFetch = async (url, init) => {
      requestUrl = String(url);
      requestMethod = init?.method ?? "";
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      redirect = init?.redirect ?? "";
      requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return response(200, successResult());
    };

    const result = await addCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME,
      text: SECRET_TEXT
    }, fetcher);

    expect(result).toEqual({
      ok: true,
      value: { bindingName: BINDING_NAME, type: "secret_text" }
    });
    expect(requestMethod).toBe("PUT");
    expect(requestUrl).toBe(
      API_BASE + "/accounts/" + ACCOUNT_ID + "/workers/scripts/" + WORKER_NAME + "/secrets"
    );
    expect(authorization).toBe("Bearer " + TOKEN);
    expect(redirect).toBe("error");
    expect(requestBody).toEqual({
      name: BINDING_NAME,
      type: "secret_text",
      text: SECRET_TEXT
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT);
  });

  it("rejects non-VIRAN binding names and malformed input before network access", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, successResult());
    };
    const base = {
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME,
      text: SECRET_TEXT
    };

    await expect(addCloudflareDataPlaneRuntimeSecret({
      ...base, bindingName: "UNRELATED_SECRET"
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_binding_name" });
    await expect(addCloudflareDataPlaneRuntimeSecret({
      ...base, text: "bad\nvalue"
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_secret_text" });
    await expect(addCloudflareDataPlaneRuntimeSecret({
      ...base, cloudflareAccountId: "bad"
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_account_id" });
    expect(calls).toBe(0);
  });

  it.each([
    [401, "token_unauthorized"],
    [403, "insufficient_permissions"],
    [404, "worker_not_found"],
    [409, "secret_binding_conflict"],
    [429, "rate_limited"],
    [422, "secret_binding_rejected"],
    [500, "secret_binding_outcome_unknown"]
  ] as const)("maps HTTP %s to a safe add result", async (status, code) => {
    const fetcher: CloudflareApiFetch = async () => response(status, {
      success: false,
      errors: [{ code: 1000, message: TOKEN + " " + SECRET_TEXT }],
      result: null
    });
    const result = await addCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME,
      text: SECRET_TEXT
    }, fetcher);
    expect(result).toEqual({ ok: false, code });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT);
  });

  it("does not retry an ambiguous add request", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      throw new Error("network lost after transmission");
    };
    await expect(addCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME,
      text: SECRET_TEXT
    }, fetcher)).resolves.toEqual({
      ok: false, code: "secret_binding_outcome_unknown"
    });
    expect(calls).toBe(1);
  });

  it("treats a malformed success envelope as an unknown add outcome", async () => {
    const fetcher: CloudflareApiFetch = async () =>
      response(200, successResult("VIRAN_DP_WRONG_BINDING"));
    await expect(addCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME,
      text: SECRET_TEXT
    }, fetcher)).resolves.toEqual({
      ok: false, code: "secret_binding_outcome_unknown"
    });
  });

  it("deletes only a VIRAN-prefixed binding and validates the provider envelope", async () => {
    let requestUrl = "";
    let requestMethod = "";
    const fetcher: CloudflareApiFetch = async (url, init) => {
      requestUrl = String(url);
      requestMethod = init?.method ?? "";
      return response(200, {
        success: true, errors: [], messages: [], result: null
      });
    };
    await expect(deleteCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME
    }, fetcher)).resolves.toEqual({
      ok: true,
      value: { bindingName: BINDING_NAME, type: "secret_text" }
    });
    expect(requestMethod).toBe("DELETE");
    expect(requestUrl).toBe(
      API_BASE + "/accounts/" + ACCOUNT_ID + "/workers/scripts/" +
        WORKER_NAME + "/secrets/" + BINDING_NAME
    );
  });

  it("refuses to delete a non-VIRAN binding", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, { success: true, result: null });
    };
    await expect(deleteCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: "UNRELATED_SECRET"
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_binding_name" });
    expect(calls).toBe(0);
  });
  it("treats a malformed delete success envelope as an unknown outcome", async () => {
    const fetcher: CloudflareApiFetch = async () => response(200, {
      success: true, errors: [], messages: [], result: { unexpected: true }
    });
    await expect(deleteCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      bindingName: BINDING_NAME
    }, fetcher)).resolves.toEqual({
      ok: false, code: "secret_binding_outcome_unknown"
    });
  });

});


describe("Cloudflare Data Plane secret metadata inspection", () => {
  it("lists only VIRAN metadata and never returns write-only secret text", async () => {
    let requestUrl = "";
    let requestMethod = "";
    let authorization = "";
    const fetcher: CloudflareApiFetch = async (url, init) => {
      requestUrl = String(url);
      requestMethod = init?.method ?? "";
      authorization = new Headers(init?.headers).get("authorization") ?? "";
      return response(200, {
        success: true,
        errors: [],
        messages: [],
        result: [
          { name: BINDING_NAME, type: "secret_text", text: SECRET_TEXT },
          { name: "VIRAN_DP_SK_0123456789ABCDEF0123456789ABCDEF", type: "secret_key", key_base64: "private-key" },
          { name: "UNRELATED_BINDING", type: "secret_text", text: "other-secret" }
        ]
      });
    };
    const result = await listCloudflareDataPlaneRuntimeSecrets({
      cloudflareAccountId: ACCOUNT_ID, apiToken: TOKEN, workerName: WORKER_NAME
    }, fetcher);
    expect(result).toEqual({
      ok: true,
      value: [
        { bindingName: BINDING_NAME, type: "secret_text" },
        { bindingName: "VIRAN_DP_SK_0123456789ABCDEF0123456789ABCDEF", type: "secret_key" }
      ]
    });
    expect(requestMethod).toBe("GET");
    expect(requestUrl).toBe(
      API_BASE + "/accounts/" + ACCOUNT_ID + "/workers/scripts/" + WORKER_NAME + "/secrets"
    );
    expect(authorization).toBe("Bearer " + TOKEN);
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT);
    expect(JSON.stringify(result)).not.toContain("private-key");
    expect(JSON.stringify(result)).not.toContain("other-secret");
  });

  it("validates the complete provider response instead of treating malformed data as absence", async () => {
    const fetcher: CloudflareApiFetch = async () => response(200, {
      success: true, errors: [], messages: [],
      result: [{ name: BINDING_NAME }]
    });
    await expect(listCloudflareDataPlaneRuntimeSecrets({
      cloudflareAccountId: ACCOUNT_ID, apiToken: TOKEN, workerName: WORKER_NAME
    }, fetcher)).resolves.toEqual({
      ok: false, code: "secret_binding_outcome_unknown"
    });
  });

  it("classifies absence as confirmed but presence as unverifiable", async () => {
    const absentFetcher: CloudflareApiFetch = async () => response(200, {
      success: true, errors: [], messages: [],
      result: [{ name: "UNRELATED_BINDING", type: "secret_text" }]
    });
    await expect(inspectCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID, apiToken: TOKEN,
      workerName: WORKER_NAME, bindingName: BINDING_NAME
    }, absentFetcher)).resolves.toEqual({
      ok: true, observation: "confirmed_absent"
    });

    const presentFetcher: CloudflareApiFetch = async () => response(200, {
      success: true, errors: [], messages: [],
      result: [{ name: BINDING_NAME, type: "secret_text", text: SECRET_TEXT }]
    });
    await expect(inspectCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID, apiToken: TOKEN,
      workerName: WORKER_NAME, bindingName: BINDING_NAME
    }, presentFetcher)).resolves.toEqual({
      ok: true, observation: "present_unverifiable", type: "secret_text"
    });
  });

  it("does not claim absence when the provider read fails", async () => {
    const fetcher: CloudflareApiFetch = async () => {
      throw new Error("network unavailable");
    };
    await expect(inspectCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID, apiToken: TOKEN,
      workerName: WORKER_NAME, bindingName: BINDING_NAME
    }, fetcher)).resolves.toEqual({
      ok: false, code: "secret_binding_outcome_unknown"
    });
  });

  it("rejects attempts to inspect non-VIRAN binding names before network access", async () => {
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, { success: true, result: [] });
    };
    await expect(inspectCloudflareDataPlaneRuntimeSecret({
      cloudflareAccountId: ACCOUNT_ID, apiToken: TOKEN,
      workerName: WORKER_NAME, bindingName: "UNRELATED_BINDING"
    }, fetcher)).resolves.toEqual({
      ok: false, code: "invalid_binding_name"
    });
    expect(calls).toBe(0);
  });
});
