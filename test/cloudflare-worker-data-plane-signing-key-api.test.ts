import { describe, expect, it } from "vitest";
import {
  addCloudflareDataPlaneSigningKey,
  dataPlaneSigningKeyBindingName
} from "../src/services/cloudflare-worker-data-plane-signing-key-api";
import type { CloudflareApiFetch } from "../src/services/cloudflare-workers-api";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TOKEN = "test-cloudflare-api-token";
const WORKER_NAME = "viran-edge";
const KEY_ID = "key_1234567890abcdef";
const API_BASE = "https://api.cloudflare.com/client/v4";

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"]
  ) as CryptoKeyPair;
  return {
    privateKeyPkcs8: new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
    publicKeyRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  };
}

async function successResult(keyId = KEY_ID) {
  const bindingName = await dataPlaneSigningKeyBindingName(keyId);
  return {
    success: true,
    errors: [],
    messages: [],
    result: {
      name: bindingName,
      type: "secret_key",
      format: "pkcs8",
      algorithm: { name: "Ed25519" },
      usages: ["sign"]
    }
  };
}

describe("Cloudflare Data Plane Ed25519 secret-key binding API", () => {
  it("uses a deterministic opaque binding name without exposing the key ID", async () => {
    const first = await dataPlaneSigningKeyBindingName(KEY_ID);
    const second = await dataPlaneSigningKeyBindingName(KEY_ID);
    expect(first).toBe(second);
    expect(first).toMatch(/^VIRAN_DP_SK_[A-F0-9]{32}$/);
    expect(first).not.toContain(KEY_ID);
    await expect(dataPlaneSigningKeyBindingName("bad")).rejects.toThrow("invalid_key_id");
  });

  it("uploads a matching Ed25519 PKCS8 key as a sign-only secret_key binding", async () => {
    const pair = await makeKeyPair();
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
      return response(200, await successResult());
    };

    const result = await addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: KEY_ID,
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher);

    const bindingName = await dataPlaneSigningKeyBindingName(KEY_ID);
    expect(result).toEqual({
      ok: true,
      value: {
        bindingName,
        algorithm: "Ed25519",
        format: "pkcs8",
        usages: ["sign"]
      }
    });
    expect(requestMethod).toBe("PUT");
    expect(requestUrl).toBe(
      API_BASE + "/accounts/" + ACCOUNT_ID + "/workers/scripts/" + WORKER_NAME + "/secrets"
    );
    expect(authorization).toBe("Bearer " + TOKEN);
    expect(redirect).toBe("error");
    expect(requestBody).toEqual({
      name: bindingName,
      type: "secret_key",
      format: "pkcs8",
      key_base64: toBase64(pair.privateKeyPkcs8),
      algorithm: { name: "Ed25519" },
      usages: ["sign"]
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(toBase64(pair.privateKeyPkcs8));
  });

  it("rejects a mismatched public/private key pair before contacting Cloudflare", async () => {
    const first = await makeKeyPair();
    const second = await makeKeyPair();
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, await successResult());
    };

    await expect(addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: KEY_ID,
      privateKeyPkcs8: first.privateKeyPkcs8,
      publicKeyRaw: second.publicKeyRaw
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "invalid_ed25519_key_pair"
    });
    expect(calls).toBe(0);
  });

  it.each([["null", null], ["undefined", undefined], ["array", []]])(
    "rejects a non-object top-level input (%s) without throwing or making a request",
    async (_label, input) => {
      let calls = 0;
      const fetcher: CloudflareApiFetch = async () => {
        calls += 1;
        return response(200, await successResult());
      };
      await expect(addCloudflareDataPlaneSigningKey(
        input as unknown as Parameters<typeof addCloudflareDataPlaneSigningKey>[0],
        fetcher
      )).resolves.toEqual({ ok: false, code: "invalid_account_id" });
      expect(calls).toBe(0);
    }
  );

  it("rejects malformed inputs before any API request", async () => {
    const pair = await makeKeyPair();
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      return response(200, await successResult());
    };

    await expect(addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: "bad",
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: KEY_ID,
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_account_id" });

    await expect(addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: "../foreign",
      keyId: KEY_ID,
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_worker_name" });

    await expect(addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: "bad",
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher)).resolves.toEqual({ ok: false, code: "invalid_key_id" });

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
  ] as const)("maps HTTP %s to a safe result without exposing provider details", async (status, code) => {
    const pair = await makeKeyPair();
    const fetcher: CloudflareApiFetch = async () => response(status, {
      success: false,
      errors: [{ code: 1000, message: TOKEN + " " + toBase64(pair.privateKeyPkcs8) }],
      result: null
    });

    const result = await addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: KEY_ID,
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher);
    expect(result).toEqual({ ok: false, code });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(toBase64(pair.privateKeyPkcs8));
  });

  it("does not blindly retry when the provider outcome is ambiguous", async () => {
    const pair = await makeKeyPair();
    let calls = 0;
    const fetcher: CloudflareApiFetch = async () => {
      calls += 1;
      throw new Error("simulated network loss after request transmission");
    };

    const result = await addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: KEY_ID,
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher);
    expect(result).toEqual({
      ok: false,
      code: "secret_binding_outcome_unknown"
    });
    expect(calls).toBe(1);
  });

  it("treats a malformed success response as an unknown outcome", async () => {
    const pair = await makeKeyPair();
    const fetcher: CloudflareApiFetch = async () => response(200, {
      success: true,
      result: { name: "wrong-binding", type: "secret_text" }
    });

    await expect(addCloudflareDataPlaneSigningKey({
      cloudflareAccountId: ACCOUNT_ID,
      apiToken: TOKEN,
      workerName: WORKER_NAME,
      keyId: KEY_ID,
      privateKeyPkcs8: pair.privateKeyPkcs8,
      publicKeyRaw: pair.publicKeyRaw
    }, fetcher)).resolves.toEqual({
      ok: false,
      code: "secret_binding_outcome_unknown"
    });
  });
});
