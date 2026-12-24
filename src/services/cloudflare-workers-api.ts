export type CloudflareWorkersAccountAccessResult =
  | { authorized: true }
  | {
      authorized: false;
      code:
        | "invalid_account_id"
        | "invalid_api_token"
        | "token_unauthorized"
        | "insufficient_permissions"
        | "account_not_accessible"
        | "rate_limited"
        | "cloudflare_api_unavailable"
        | "invalid_cloudflare_api_response";
    };

export type CloudflareApiFetch = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const API_BASE = "https://api.cloudflare.com/client/v4";

/**
 * Read-only proof that a token can access the exact Cloudflare Account and
 * Workers API needed by VIRAN. It never creates or changes a remote resource.
 *
 * The endpoint accepts Workers Scripts Write and the relevant Workers roles.
 * A successful empty list is valid: an account need not already contain a Worker.
 */
export async function verifyCloudflareWorkersAccountAccess(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkersAccountAccessResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { authorized: false, code: "invalid_account_id" };
  }
  if (typeof input.cloudflareAccountId !== "string" ||
      !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) {
    return { authorized: false, code: "invalid_account_id" };
  }
  if (typeof input.apiToken !== "string" ||
      input.apiToken.length === 0 ||
      input.apiToken.trim() !== input.apiToken ||
      /[\u0000-\u0020\u007f]/.test(input.apiToken)) {
    return { authorized: false, code: "invalid_api_token" };
  }

  let response: Response;
  try {
    response = await fetcher(
      `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/workers?per_page=1`,
      {
        method: "GET",
        headers: {
          authorization: `Bearer ${input.apiToken}`,
          accept: "application/json"
        },
        redirect: "error"
      }
    );
  } catch {
    return { authorized: false, code: "cloudflare_api_unavailable" };
  }

  if (response.status === 401) {
    return { authorized: false, code: "token_unauthorized" };
  }
  if (response.status === 403) {
    return { authorized: false, code: "insufficient_permissions" };
  }
  if (response.status === 404) {
    return { authorized: false, code: "account_not_accessible" };
  }
  if (response.status === 429) {
    return { authorized: false, code: "rate_limited" };
  }
  if (!response.ok) {
    return { authorized: false, code: "cloudflare_api_unavailable" };
  }

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    return { authorized: false, code: "invalid_cloudflare_api_response" };
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { authorized: false, code: "invalid_cloudflare_api_response" };
  }
  const envelope = payload as Record<string, unknown>;
  if (envelope.success !== true || !Array.isArray(envelope.result)) {
    return { authorized: false, code: "invalid_cloudflare_api_response" };
  }

  return { authorized: true };
}


export type CloudflareWorkerReadErrorCode =
  | "invalid_account_id"
  | "invalid_api_token"
  | "invalid_worker_name"
  | "token_unauthorized"
  | "insufficient_permissions"
  | "account_not_accessible"
  | "worker_not_found"
  | "rate_limited"
  | "cloudflare_api_unavailable"
  | "invalid_cloudflare_api_response";

export type CloudflareWorkerReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: CloudflareWorkerReadErrorCode };

export interface CloudflareWorkerScriptSummary {
  id: string;
  createdOn?: string;
  modifiedOn?: string;
}

export interface CloudflareWorkerSubdomainState {
  enabled: boolean;
  previewsEnabled: boolean;
}

function validWorkerReadInput(accountId: string, apiToken: string): CloudflareWorkerReadErrorCode | null {
  if (typeof accountId !== "string" || !ACCOUNT_ID_PATTERN.test(accountId)) {
    return "invalid_account_id";
  }
  if (typeof apiToken !== "string" || apiToken.length === 0 ||
      apiToken.trim() !== apiToken || /[\u0000-\u0020\u007f]/.test(apiToken)) {
    return "invalid_api_token";
  }
  return null;
}

function validWorkerName(workerName: string): boolean {
  return typeof workerName === "string" &&
    workerName.length > 0 &&
    workerName.length <= 63 &&
    /^[a-z0-9_][a-z0-9_-]*$/.test(workerName);
}

function validCloudflareWorkerId(workerId: unknown): workerId is string {
  return typeof workerId === "string" &&
    workerId.length >= 1 &&
    workerId.length <= 128 &&
    workerId.trim() === workerId &&
    !/[\u0000-\u001f\u007f]/.test(workerId);
}

async function readCloudflareJson<T>(
  url: string,
  apiToken: string,
  parse: (result: unknown) => T | null,
  fetcher: CloudflareApiFetch
): Promise<CloudflareWorkerReadResult<T>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${apiToken}`,
        accept: "application/json"
      },
      redirect: "error"
    });
  } catch {
    return { ok: false, code: "cloudflare_api_unavailable" };
  }

  if (response.status === 401) return { ok: false, code: "token_unauthorized" };
  if (response.status === 403) return { ok: false, code: "insufficient_permissions" };
  if (response.status === 404) return { ok: false, code: "worker_not_found" };
  if (response.status === 429) return { ok: false, code: "rate_limited" };
  if (!response.ok) return { ok: false, code: "cloudflare_api_unavailable" };

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    return { ok: false, code: "invalid_cloudflare_api_response" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "invalid_cloudflare_api_response" };
  }

  const envelope = payload as Record<string, unknown>;
  if (envelope.success !== true || !Object.hasOwn(envelope, "result")) {
    return { ok: false, code: "invalid_cloudflare_api_response" };
  }
  const value = parse(envelope.result);
  return value === null
    ? { ok: false, code: "invalid_cloudflare_api_response" }
    : { ok: true, value };
}

/** Lists Worker script names in an account. This operation is read-only. */
export async function listCloudflareWorkerScripts(
  input: { cloudflareAccountId: string; apiToken: string },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerReadResult<CloudflareWorkerScriptSummary[]>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_account_id" };
  }
  const invalid = validWorkerReadInput(input.cloudflareAccountId, input.apiToken);
  if (invalid) return { ok: false, code: invalid };

  return readCloudflareJson(
    `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/scripts`,
    input.apiToken,
    result => {
      if (!Array.isArray(result)) return null;
      const scripts: CloudflareWorkerScriptSummary[] = [];
      for (const item of result) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return null;
        const row = item as Record<string, unknown>;
        if (typeof row.id !== "string" || !validWorkerName(row.id)) return null;
        if (row.created_on !== undefined && typeof row.created_on !== "string") return null;
        if (row.modified_on !== undefined && typeof row.modified_on !== "string") return null;
        scripts.push({
          id: row.id,
          ...(typeof row.created_on === "string" ? { createdOn: row.created_on } : {}),
          ...(typeof row.modified_on === "string" ? { modifiedOn: row.modified_on } : {})
        });
      }
      return scripts;
    },
    fetcher
  );
}

/** Reads workers.dev activation without enabling or changing it. */
export async function getCloudflareWorkerSubdomainState(
  input: { cloudflareAccountId: string; workerName: string; apiToken: string },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerReadResult<CloudflareWorkerSubdomainState>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_account_id" };
  }
  const invalid = validWorkerReadInput(input.cloudflareAccountId, input.apiToken);
  if (invalid) return { ok: false, code: invalid };
  if (!validWorkerName(input.workerName)) return { ok: false, code: "invalid_worker_name" };

  return readCloudflareJson(
    `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/scripts/${encodeURIComponent(input.workerName)}/subdomain`,
    input.apiToken,
    result => {
      if (!result || typeof result !== "object" || Array.isArray(result)) return null;
      const state = result as Record<string, unknown>;
      if (typeof state.enabled !== "boolean" ||
          typeof state.previews_enabled !== "boolean") return null;
      return {
        enabled: state.enabled,
        previewsEnabled: state.previews_enabled
      };
    },
    fetcher
  );
}


export interface CloudflareWorkerScriptDetails extends CloudflareWorkerScriptSummary {
  workerId: string;
  deployedOn?: string | null;
  updatedOn?: string;
  tags: string[];
  subdomain: CloudflareWorkerSubdomainState & {
    url?: string;
    previewUrlSuffix?: string;
  };
}

/** Reads the Worker resource record, including its assigned workers.dev URL when present. */
export async function getCloudflareWorkerScript(
  input: { cloudflareAccountId: string; workerName: string; apiToken: string },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerReadResult<CloudflareWorkerScriptDetails>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_account_id" };
  }
  const invalid = validWorkerReadInput(input.cloudflareAccountId, input.apiToken);
  if (invalid) return { ok: false, code: invalid };
  if (!validWorkerName(input.workerName)) return { ok: false, code: "invalid_worker_name" };

  return readCloudflareJson(
    `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/workers/${encodeURIComponent(input.workerName)}`,
    input.apiToken,
    result => {
      if (!result || typeof result !== "object" || Array.isArray(result)) return null;
      const row = result as Record<string, unknown>;
      if (row.name !== input.workerName || !validCloudflareWorkerId(row.id)) return null;
      if (typeof row.created_on !== "string" || typeof row.updated_on !== "string") return null;
      if (row.deployed_on !== undefined && row.deployed_on !== null &&
          typeof row.deployed_on !== "string") return null;
      if (!Array.isArray(row.tags) ||
          row.tags.some(tag => typeof tag !== "string" || tag.length > 1024 || /[,&]/.test(tag))) return null;
      if (!row.subdomain || typeof row.subdomain !== "object" || Array.isArray(row.subdomain)) return null;

      const raw = row.subdomain as Record<string, unknown>;
      if (typeof raw.enabled !== "boolean" ||
          typeof raw.previews_enabled !== "boolean") return null;
      if (raw.url !== undefined && typeof raw.url !== "string") return null;
      if (raw.preview_url_suffix !== undefined &&
          typeof raw.preview_url_suffix !== "string") return null;
      if (typeof raw.url === "string") {
        try {
          const url = new URL(raw.url);
          if (url.protocol !== "https:" || url.port !== "" || url.username || url.password ||
              !url.hostname.endsWith(".workers.dev") ||
              url.pathname !== "/" || url.search || url.hash) return null;
        } catch {
          return null;
        }
      }

      return {
        id: input.workerName,
        workerId: row.id,
        createdOn: row.created_on,
        updatedOn: row.updated_on,
        ...(row.deployed_on === null || typeof row.deployed_on === "string"
          ? { deployedOn: row.deployed_on }
          : {}),
        tags: [...row.tags] as string[],
        subdomain: {
          enabled: raw.enabled,
          previewsEnabled: raw.previews_enabled,
          ...(typeof raw.url === "string" ? { url: raw.url } : {}),
          ...(typeof raw.preview_url_suffix === "string"
            ? { previewUrlSuffix: raw.preview_url_suffix }
            : {})
        }
      };
    },
    fetcher
  );
}


export interface CloudflareWorkersAccountSubdomain {
  subdomain: string;
}

/** Reads the account-level workers.dev subdomain; never creates or changes it. */
export async function getCloudflareWorkersAccountSubdomain(
  input: { cloudflareAccountId: string; apiToken: string },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerReadResult<CloudflareWorkersAccountSubdomain>> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_account_id" };
  }
  const invalid = validWorkerReadInput(input.cloudflareAccountId, input.apiToken);
  if (invalid) return { ok: false, code: invalid };

  return readCloudflareJson(
    `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/subdomain`,
    input.apiToken,
    result => {
      if (!result || typeof result !== "object" || Array.isArray(result)) return null;
      const raw = result as Record<string, unknown>;
      if (typeof raw.subdomain !== "string" ||
          raw.subdomain.length < 1 ||
          raw.subdomain.length > 63 ||
          !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(raw.subdomain)) return null;
      return { subdomain: raw.subdomain };
    },
    fetcher
  );
}
