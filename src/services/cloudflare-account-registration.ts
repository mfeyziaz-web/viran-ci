import {
  decryptCloudflareAccountToken,
  encryptCloudflareAccountToken,
  type CloudflareAccountTokenKey
} from "./cloudflare-account-token-crypto";
import {
  verifyCloudflareWorkersAccountAccess,
  type CloudflareWorkersAccountAccessResult
} from "./cloudflare-workers-api";

export interface CloudflareAccountRegistrationEnv {
  DB: D1Database;
  tokenKeys: readonly CloudflareAccountTokenKey[];
  verifyAccess?: (input: {
    cloudflareAccountId: string;
    apiToken: string;
  }) => Promise<CloudflareWorkersAccountAccessResult>;
}

export interface RegisterCloudflareAccountInput {
  label: string;
  cloudflareAccountId: string;
  apiToken: string;
  requestedAt: number;
}

export type CloudflareAccountRegistrationResult =
  | {
      status: "registered";
      accountId: string;
      label: string;
      cloudflareAccountId: string;
    }
  | {
      status: "rejected";
      code:
        | "invalid_input"
        | "account_already_registered"
        | "label_already_used"
        | "token_key_unavailable"
        | "cloudflare_access_verification_failed"
        | "database_conflict";
    };

interface ExistingAccountRow {
  id: string;
  label: string;
  cloudflare_account_id: string;
}

function validInput(input: RegisterCloudflareAccountInput): boolean {
  return typeof input.label === "string" &&
    input.label.length > 0 &&
    input.label.length <= 64 &&
    input.label.trim() === input.label &&
    !/[\u0000-\u001f\u007f]/.test(input.label) &&
    typeof input.cloudflareAccountId === "string" &&
    /^[a-fA-F0-9]{32}$/.test(input.cloudflareAccountId) &&
    typeof input.apiToken === "string" &&
    input.apiToken.length > 0 &&
    input.apiToken.trim() === input.apiToken &&
    !/[\u0000-\u0020\u007f]/.test(input.apiToken) &&
    Number.isSafeInteger(input.requestedAt) &&
    input.requestedAt > 0;
}

async function findExistingByAccountId(
  db: D1Database,
  cloudflareAccountId: string
): Promise<ExistingAccountRow | null> {
  return db.prepare(
    "SELECT id, label, cloudflare_account_id FROM cloudflare_accounts WHERE cloudflare_account_id = ? LIMIT 1"
  ).bind(cloudflareAccountId).first<ExistingAccountRow>();
}

async function findExistingByLabel(
  db: D1Database,
  label: string
): Promise<ExistingAccountRow | null> {
  return db.prepare(
    "SELECT id, label, cloudflare_account_id FROM cloudflare_accounts WHERE label = ? LIMIT 1"
  ).bind(label).first<ExistingAccountRow>();
}

/**
 * Registers an account only after a read-only Workers API permission check.
 * The API token is encrypted before it is written to D1 and is never returned.
 * This service does not create or modify any remote Cloudflare resource.
 */
export async function registerCloudflareAccount(
  env: CloudflareAccountRegistrationEnv,
  input: RegisterCloudflareAccountInput
): Promise<CloudflareAccountRegistrationResult> {
  if (!validInput(input)) return { status: "rejected", code: "invalid_input" };

  if (await findExistingByAccountId(env.DB, input.cloudflareAccountId.toLowerCase())) {
    return { status: "rejected", code: "account_already_registered" };
  }
  if (await findExistingByLabel(env.DB, input.label)) {
    return { status: "rejected", code: "label_already_used" };
  }

  const verifyAccess = env.verifyAccess ?? verifyCloudflareWorkersAccountAccess;
  let verification: CloudflareWorkersAccountAccessResult;
  try {
    verification = await verifyAccess({
      cloudflareAccountId: input.cloudflareAccountId.toLowerCase(),
      apiToken: input.apiToken
    });
  } catch {
    return { status: "rejected", code: "cloudflare_access_verification_failed" };
  }
  if (!verification.authorized) {
    return { status: "rejected", code: "cloudflare_access_verification_failed" };
  }

  const accountId = "cf_account_" + crypto.randomUUID();
  let encrypted;
  try {
    encrypted = await encryptCloudflareAccountToken(
      input.apiToken,
      accountId,
      env.tokenKeys
    );
  } catch {
    return { status: "rejected", code: "token_key_unavailable" };
  }

  try {
    await env.DB.prepare(
      "INSERT INTO cloudflare_accounts (id, label, cloudflare_account_id, status, api_token_ciphertext, token_key_version, token_fingerprint, last_api_success_at, last_api_failure_at, last_api_error_code, created_at, updated_at, disabled_at) VALUES (?, ?, ?, 'active', ?, ?, NULL, ?, NULL, NULL, ?, ?, NULL)"
    ).bind(
      accountId,
      input.label,
      input.cloudflareAccountId.toLowerCase(),
      encrypted.ciphertext,
      encrypted.keyVersion,
      input.requestedAt,
      input.requestedAt,
      input.requestedAt
    ).run();
  } catch {
    const existingAccount = await findExistingByAccountId(env.DB, input.cloudflareAccountId);
    if (existingAccount) {
      return { status: "rejected", code: "account_already_registered" };
    }
    const existingLabel = await findExistingByLabel(env.DB, input.label);
    if (existingLabel) {
      return { status: "rejected", code: "label_already_used" };
    }
    return { status: "rejected", code: "database_conflict" };
  }

  return {
    status: "registered",
    accountId,
    label: input.label,
    cloudflareAccountId: input.cloudflareAccountId.toLowerCase()
  };
}

/**
 * Internal helper for Provider calls. It returns the decrypted token only to
 * the caller and only when the stored key version is available.
 */
export async function decryptRegisteredCloudflareAccountToken(
  env: Pick<CloudflareAccountRegistrationEnv, "DB" | "tokenKeys">,
  accountId: string
): Promise<string | null> {
  if (typeof accountId !== "string" || accountId.length === 0 || accountId.length > 128) {
    return null;
  }

  const row = await env.DB.prepare(
    "SELECT api_token_ciphertext, token_key_version FROM cloudflare_accounts WHERE id = ? AND status = 'active' LIMIT 1"
  ).bind(accountId).first<{
    api_token_ciphertext: string;
    token_key_version: number;
  }>();

  if (!row) return null;
  return decryptCloudflareAccountToken(
    row.api_token_ciphertext,
    row.token_key_version,
    accountId,
    env.tokenKeys
  );
}
