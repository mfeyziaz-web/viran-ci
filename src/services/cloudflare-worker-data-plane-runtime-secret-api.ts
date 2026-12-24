import type { CloudflareApiFetch } from "./cloudflare-workers-api";

const API_BASE = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const WORKER_NAME_PATTERN = /^[a-z0-9_][a-z0-9_-]*$/;
const BINDING_NAME_PATTERN = /^VIRAN_DP_[A-Z0-9_]{1,120}$/;
const MAX_SECRET_TEXT_BYTES = 4096;

export type CloudflareDataPlaneRuntimeSecretErrorCode =
  | "invalid_account_id"
  | "invalid_api_token"
  | "invalid_worker_name"
  | "invalid_binding_name"
  | "invalid_secret_text"
  | "token_unauthorized"
  | "insufficient_permissions"
  | "worker_not_found"
  | "rate_limited"
  | "secret_binding_conflict"
  | "secret_binding_rejected"
  | "secret_binding_outcome_unknown";

export type CloudflareDataPlaneRuntimeSecretResult =
  | { ok: true; value: { bindingName: string; type: "secret_text" } }
  | { ok: false; code: CloudflareDataPlaneRuntimeSecretErrorCode };

export interface CloudflareDataPlaneRuntimeSecretInput {
  cloudflareAccountId: string;
  apiToken: string;
  workerName: string;
  bindingName: string;
  text: string;
}

function validCredentials(input: CloudflareDataPlaneRuntimeSecretInput):
  CloudflareDataPlaneRuntimeSecretErrorCode | null {
  if (typeof input.cloudflareAccountId !== "string" ||
      !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) return "invalid_account_id";
  if (typeof input.apiToken !== "string" ||
      input.apiToken.length === 0 ||
      input.apiToken.trim() !== input.apiToken ||
      [...input.apiToken].some(character => { const code = character.charCodeAt(0); return code <= 0x20 || code === 0x7f; })) return "invalid_api_token";
  if (typeof input.workerName !== "string" ||
      input.workerName.length === 0 ||
      input.workerName.length > 63 ||
      !WORKER_NAME_PATTERN.test(input.workerName)) return "invalid_worker_name";
  if (typeof input.bindingName !== "string" ||
      !BINDING_NAME_PATTERN.test(input.bindingName)) return "invalid_binding_name";
  if (typeof input.text !== "string" ||
      input.text.length === 0 ||
      new TextEncoder().encode(input.text).byteLength > MAX_SECRET_TEXT_BYTES ||
      /[\u0000-\u001f\u007f]/.test(input.text)) return "invalid_secret_text";
  return null;
}

function parseSuccessEnvelope(value: unknown, bindingName: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const envelope = value as Record<string, unknown>;
  if (envelope.success !== true ||
      !envelope.result ||
      typeof envelope.result !== "object" ||
      Array.isArray(envelope.result)) return false;
  const result = envelope.result as Record<string, unknown>;
  return result.name === bindingName && result.type === "secret_text";
}

function mapFailure(status: number): CloudflareDataPlaneRuntimeSecretErrorCode {
  if (status === 401) return "token_unauthorized";
  if (status === 403) return "insufficient_permissions";
  if (status === 404) return "worker_not_found";
  if (status === 409) return "secret_binding_conflict";
  if (status === 429) return "rate_limited";
  if (status >= 400 && status < 500) return "secret_binding_rejected";
  return "secret_binding_outcome_unknown";
}

/**
 * Adds one VIRAN-owned secret_text binding to an existing Worker.
 *
 * The value is write-only input: it is never returned, logged, or included in
 * the result. This function performs exactly one request and never overwrites
 * or retries a binding. Network errors, 5xx responses, and malformed success
 * envelopes are treated as unknown outcomes and require reconciliation.
 */
export async function addCloudflareDataPlaneRuntimeSecret(
  input: CloudflareDataPlaneRuntimeSecretInput,
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareDataPlaneRuntimeSecretResult> {
  const invalid = validCredentials(input);
  if (invalid) return { ok: false, code: invalid };

  let response: Response;
  try {
    response = await fetcher(
      API_BASE + "/accounts/" + input.cloudflareAccountId +
        "/workers/scripts/" + encodeURIComponent(input.workerName) + "/secrets",
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + input.apiToken,
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          name: input.bindingName,
          type: "secret_text",
          text: input.text
        }),
        redirect: "error"
      }
    );
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  if (!response.ok) return { ok: false, code: mapFailure(response.status) };

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }
  if (!parseSuccessEnvelope(payload, input.bindingName)) {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  return { ok: true, value: { bindingName: input.bindingName, type: "secret_text" } };
}

/**
 * Deletes only a VIRAN-prefixed secret binding. This is a compensating action,
 * not proof that the binding is absent if the API outcome is unknown.
 */
export async function deleteCloudflareDataPlaneRuntimeSecret(
  input: Pick<CloudflareDataPlaneRuntimeSecretInput,
    "cloudflareAccountId" | "apiToken" | "workerName" | "bindingName">,
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareDataPlaneRuntimeSecretResult> {
  if (typeof input.cloudflareAccountId !== "string" ||
      !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) {
    return { ok: false, code: "invalid_account_id" };
  }
  if (typeof input.apiToken !== "string" ||
      input.apiToken.length === 0 ||
      input.apiToken.trim() !== input.apiToken ||
      /[\u0000-\u0020\u007f]/.test(input.apiToken)) {
    return { ok: false, code: "invalid_api_token" };
  }
  if (typeof input.workerName !== "string" ||
      input.workerName.length === 0 ||
      input.workerName.length > 63 ||
      !WORKER_NAME_PATTERN.test(input.workerName)) {
    return { ok: false, code: "invalid_worker_name" };
  }
  if (typeof input.bindingName !== "string" ||
      !BINDING_NAME_PATTERN.test(input.bindingName)) {
    return { ok: false, code: "invalid_binding_name" };
  }

  let response: Response;
  try {
    response = await fetcher(
      API_BASE + "/accounts/" + input.cloudflareAccountId +
        "/workers/scripts/" + encodeURIComponent(input.workerName) +
        "/secrets/" + encodeURIComponent(input.bindingName),
      {
        method: "DELETE",
        headers: {
          authorization: "Bearer " + input.apiToken,
          accept: "application/json"
        },
        redirect: "error"
      }
    );
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  if (!response.ok) return { ok: false, code: mapFailure(response.status) };

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      (payload as Record<string, unknown>).success !== true ||
      (payload as Record<string, unknown>).result !== null) {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  return { ok: true, value: { bindingName: input.bindingName, type: "secret_text" } };
}


export interface CloudflareDataPlaneRuntimeSecretMetadata {
  bindingName: string;
  type: "secret_text" | "secret_key";
}

export type CloudflareDataPlaneRuntimeSecretListResult =
  | { ok: true; value: CloudflareDataPlaneRuntimeSecretMetadata[] }
  | { ok: false; code: CloudflareDataPlaneRuntimeSecretErrorCode };

function validReadInput(input: {
  cloudflareAccountId: string;
  apiToken: string;
  workerName: string;
}): CloudflareDataPlaneRuntimeSecretErrorCode | null {
  if (typeof input.cloudflareAccountId !== "string" ||
      !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) return "invalid_account_id";
  if (typeof input.apiToken !== "string" ||
      input.apiToken.length === 0 ||
      input.apiToken.trim() !== input.apiToken ||
      [...input.apiToken].some(character => { const code = character.charCodeAt(0); return code <= 0x20 || code === 0x7f; })) return "invalid_api_token";
  if (typeof input.workerName !== "string" ||
      input.workerName.length === 0 ||
      input.workerName.length > 63 ||
      !WORKER_NAME_PATTERN.test(input.workerName)) return "invalid_worker_name";
  return null;
}

/**
 * Lists only VIRAN-owned secret binding metadata. Cloudflare marks secret
 * payload fields write-only; this function deliberately discards every field
 * except the binding name and kind and never returns secret material.
 */
export async function listCloudflareDataPlaneRuntimeSecrets(
  input: { cloudflareAccountId: string; apiToken: string; workerName: string },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareDataPlaneRuntimeSecretListResult> {
  const invalid = validReadInput(input);
  if (invalid) return { ok: false, code: invalid };

  let response: Response;
  try {
    response = await fetcher(
      API_BASE + "/accounts/" + input.cloudflareAccountId +
        "/workers/scripts/" + encodeURIComponent(input.workerName) + "/secrets",
      {
        method: "GET",
        headers: {
          authorization: "Bearer " + input.apiToken,
          accept: "application/json"
        },
        redirect: "error"
      }
    );
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  if (!response.ok) return { ok: false, code: mapFailure(response.status) };

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }
  const envelope = payload as Record<string, unknown>;
  if (envelope.success !== true || !Array.isArray(envelope.result)) {
    return { ok: false, code: "secret_binding_outcome_unknown" };
  }

  const metadata: CloudflareDataPlaneRuntimeSecretMetadata[] = [];
  for (const item of envelope.result) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, code: "secret_binding_outcome_unknown" };
    }
    const row = item as Record<string, unknown>;
    if (typeof row.name !== "string" ||
        !/^[A-Z][A-Z0-9_]{0,127}$/.test(row.name) ||
        (row.type !== "secret_text" && row.type !== "secret_key")) {
      return { ok: false, code: "secret_binding_outcome_unknown" };
    }
    if (row.name.startsWith("VIRAN_DP_")) {
      metadata.push({ bindingName: row.name, type: row.type });
    }
  }
  return { ok: true, value: metadata };
}

export type CloudflareDataPlaneRuntimeSecretObservation =
  | { ok: true; observation: "confirmed_absent" }
  | { ok: true; observation: "present_unverifiable"; type: "secret_text" | "secret_key" }
  | { ok: false; code: CloudflareDataPlaneRuntimeSecretErrorCode };

/**
 * Presence is not proof that a write-only secret matches its desired digest.
 * Only a successful list that omits the binding can confirm absence. Presence
 * remains unverifiable and must not move an outcome_unknown journal step to
 * applied or make it retryable.
 */
export async function inspectCloudflareDataPlaneRuntimeSecret(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    bindingName: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareDataPlaneRuntimeSecretObservation> {
  if (typeof input.bindingName !== "string" ||
      !/^VIRAN_DP_[A-Z0-9_]{1,120}$/.test(input.bindingName)) {
    return { ok: false, code: "invalid_binding_name" };
  }
  const listed = await listCloudflareDataPlaneRuntimeSecrets(input, fetcher);
  if (!listed.ok) return listed;
  const found = listed.value.find(item => item.bindingName === input.bindingName);
  return found
    ? { ok: true, observation: "present_unverifiable", type: found.type }
    : { ok: true, observation: "confirmed_absent" };
}
