import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  decryptRegisteredCloudflareAccountToken,
  registerCloudflareAccount,
  type CloudflareAccountRegistrationEnv,
  type RegisterCloudflareAccountInput
} from "../src/services/cloudflare-account-registration";
import {
  type CloudflareAccountTokenKey
} from "../src/services/cloudflare-account-token-crypto";

const NOW = 1_800_000_000_000;
const TOKEN = "test-cloudflare-api-token-never-store-plaintext";
const TOKEN_KEY: CloudflareAccountTokenKey = {
  version: 3,
  status: "active",
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
};

function accountId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 32);
}

function input(overrides: Partial<RegisterCloudflareAccountInput> = {}): RegisterCloudflareAccountInput {
  return {
    label: "test-account-" + crypto.randomUUID(),
    cloudflareAccountId: accountId(),
    apiToken: TOKEN,
    requestedAt: NOW,
    ...overrides
  };
}

function serviceEnv(
  verifyAccess: CloudflareAccountRegistrationEnv["verifyAccess"] = async () => ({ authorized: true }),
  tokenKeys: readonly CloudflareAccountTokenKey[] = [TOKEN_KEY]
): CloudflareAccountRegistrationEnv {
  return {
    DB: env.PRODUCTION_MIGRATION_DB,
    tokenKeys,
    verifyAccess
  };
}

describe("Cloudflare account registration", () => {
  it("verifies access and stores only an account-bound encrypted API token", async () => {
    const request = input();
    let verifiedAccountId = "";
    let verifiedToken = "";
    const result = await registerCloudflareAccount(serviceEnv(async value => {
      verifiedAccountId = value.cloudflareAccountId;
      verifiedToken = value.apiToken;
      return { authorized: true };
    }), request);

    expect(result).toMatchObject({
      status: "registered",
      label: request.label,
      cloudflareAccountId: request.cloudflareAccountId
    });
    if (result.status !== "registered") throw new Error("expected_registered_account");
    expect(verifiedAccountId).toBe(request.cloudflareAccountId);
    expect(verifiedToken).toBe(TOKEN);

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT api_token_ciphertext, token_key_version, status FROM cloudflare_accounts WHERE id=?"
    ).bind(result.accountId).first<{
      api_token_ciphertext: string;
      token_key_version: number;
      status: string;
    }>();
    expect(row?.status).toBe("active");
    expect(row?.token_key_version).toBe(TOKEN_KEY.version);
    expect(row?.api_token_ciphertext).not.toContain(TOKEN);

    await expect(
      decryptRegisteredCloudflareAccountToken(serviceEnv(), result.accountId)
    ).resolves.toBe(TOKEN);
  });

  it("does not store an account when Cloudflare rejects the token", async () => {
    const request = input();
    const result = await registerCloudflareAccount(serviceEnv(async () => ({
      authorized: false,
      code: "insufficient_permissions"
    })), request);

    expect(result).toEqual({
      status: "rejected",
      code: "cloudflare_access_verification_failed"
    });
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT id FROM cloudflare_accounts WHERE cloudflare_account_id=?"
    ).bind(request.cloudflareAccountId).first<{ id: string }>();
    expect(row).toBeNull();
  });

  it("rejects duplicate Cloudflare accounts and labels before verifying another token", async () => {
    const firstInput = input();
    const first = await registerCloudflareAccount(serviceEnv(), firstInput);
    if (first.status !== "registered") throw new Error("expected_initial_registration");

    let verifyCalls = 0;
    const duplicateAccount = await registerCloudflareAccount(serviceEnv(async () => {
      verifyCalls += 1;
      return { authorized: true };
    }), input({
      label: firstInput.label + "-other",
      cloudflareAccountId: firstInput.cloudflareAccountId.toUpperCase()
    }));
    expect(duplicateAccount).toEqual({
      status: "rejected",
      code: "account_already_registered"
    });

    const duplicateLabel = await registerCloudflareAccount(serviceEnv(async () => {
      verifyCalls += 1;
      return { authorized: true };
    }), input({
      label: firstInput.label,
      cloudflareAccountId: accountId()
    }));
    expect(duplicateLabel).toEqual({
      status: "rejected",
      code: "label_already_used"
    });
    expect(verifyCalls).toBe(0);
  });

  it("rejects malformed input without contacting Cloudflare", async () => {
    let verifyCalls = 0;
    const result = await registerCloudflareAccount(serviceEnv(async () => {
      verifyCalls += 1;
      return { authorized: true };
    }), input({ label: " invalid label " }));

    expect(result).toEqual({ status: "rejected", code: "invalid_input" });
    expect(verifyCalls).toBe(0);
  });

  it("does not store the token when the encryption keyring is unavailable", async () => {
    const request = input();
    const result = await registerCloudflareAccount(
      serviceEnv(async () => ({ authorized: true }), []),
      request
    );

    expect(result).toEqual({ status: "rejected", code: "token_key_unavailable" });
    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT id FROM cloudflare_accounts WHERE cloudflare_account_id=?"
    ).bind(request.cloudflareAccountId).first<{ id: string }>();
    expect(row).toBeNull();
  });
});
