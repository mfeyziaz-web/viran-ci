import {
  getCloudflareWorkerScript,
  type CloudflareApiFetch,
  type CloudflareWorkerReadErrorCode,
  type CloudflareWorkerScriptDetails
} from "./cloudflare-workers-api";

const API_BASE = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const WORKER_NAME_PATTERN = /^[a-z0-9_][a-z0-9_-]*$/;

export type CloudflareWorkerInfrastructureErrorCode =
  | CloudflareWorkerReadErrorCode
  | "invalid_viran_account_id"
  | "invalid_input"
  | "worker_name_conflict"
  | "creation_rejected"
  | "creation_outcome_unknown";

export type CloudflareWorkerInfrastructureResult =
  | {
      ok: true;
      value: {
        status: "created" | "already_managed" | "reconciled";
        worker: CloudflareWorkerScriptDetails;
      };
    }
  | {
      ok: false;
      code: CloudflareWorkerInfrastructureErrorCode;
    };

function validInput(input: {
  cloudflareAccountId: string;
  apiToken: string;
  workerName: string;
  viranAccountId: string;
}): boolean {
  return typeof input.cloudflareAccountId === "string" &&
    ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId) &&
    typeof input.apiToken === "string" &&
    input.apiToken.length > 0 &&
    input.apiToken.trim() === input.apiToken &&
    !/[\u0000-\u0020\u007f]/.test(input.apiToken) &&
    typeof input.workerName === "string" &&
    input.workerName.length > 0 &&
    input.workerName.length <= 63 &&
    WORKER_NAME_PATTERN.test(input.workerName) &&
    typeof input.viranAccountId === "string" &&
    input.viranAccountId.length > 0 &&
    input.viranAccountId.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(input.viranAccountId);
}

/**
 * This tag is an operational ownership marker, not a cryptographic trust
 * boundary. It prevents accidental adoption/overwrite of unrelated Workers.
 */
export function cloudflareWorkerOwnershipTag(viranAccountId: string): string {
  if (typeof viranAccountId !== "string" ||
      viranAccountId.length === 0 ||
      viranAccountId.length > 128 ||
      !/^[A-Za-z0-9_-]+$/.test(viranAccountId)) {
    throw new Error("invalid_viran_account_id");
  }
  return `viran-managed-v1:${viranAccountId}`;
}

type ExistingWorkerCheck =
  | { kind: "missing" }
  | { kind: "owned"; worker: CloudflareWorkerScriptDetails }
  | { kind: "conflict" }
  | { kind: "error"; code: CloudflareWorkerReadErrorCode };

async function inspectExistingWorker(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
  },
  ownershipTag: string,
  fetcher: CloudflareApiFetch
): Promise<ExistingWorkerCheck> {
  const result = await getCloudflareWorkerScript(input, fetcher);
  if (result.ok) {
    return result.value.tags.includes(ownershipTag)
      ? { kind: "owned", worker: result.value }
      : { kind: "conflict" };
  }
  if (result.code === "worker_not_found") return { kind: "missing" };
  return { kind: "error", code: result.code };
}

function resultFromCheck(
  check: ExistingWorkerCheck
): CloudflareWorkerInfrastructureResult | null {
  if (check.kind === "owned") {
    return { ok: true, value: { status: "already_managed", worker: check.worker } };
  }
  if (check.kind === "conflict") {
    return { ok: false, code: "worker_name_conflict" };
  }
  if (check.kind === "error") {
    return { ok: false, code: check.code };
  }
  return null;
}

export type CloudflareWorkerResourceReconciliationResult =
  | { ok: true; value: { status: "found"; worker: CloudflareWorkerScriptDetails } }
  | { ok: true; value: { status: "not_found" } }
  | { ok: false; code: CloudflareWorkerInfrastructureErrorCode };

/**
 * Read-only reconciliation for a previously attempted Worker resource creation.
 * This function never sends POST/PUT/PATCH/DELETE and never adopts an unowned Worker.
 */
export async function reconcileCloudflareWorkerResource(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    viranAccountId: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerResourceReconciliationResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_input" };
  }
  if (!validInput(input)) {
    if (typeof input.viranAccountId !== "string" ||
        input.viranAccountId.length === 0 ||
        input.viranAccountId.length > 128 ||
        !/^[A-Za-z0-9_-]+$/.test(input.viranAccountId)) {
      return { ok: false, code: "invalid_viran_account_id" };
    }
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
    return { ok: false, code: "invalid_worker_name" };
  }

  const check = await inspectExistingWorker(input, cloudflareWorkerOwnershipTag(input.viranAccountId), fetcher);
  if (check.kind === "owned") {
    return { ok: true, value: { status: "found", worker: check.worker } };
  }
  if (check.kind === "missing") {
    return { ok: true, value: { status: "not_found" } };
  }
  if (check.kind === "conflict") {
    return { ok: false, code: "worker_name_conflict" };
  }
  return { ok: false, code: check.code };
}

/**
 * Creates only the Cloudflare Worker resource record.
 *
 * It does not upload code, create a version, deploy, enable workers.dev, or
 * change the account-level workers.dev subdomain. Existing unowned Workers
 * are never overwritten. After any ambiguous POST outcome, a GET reconciliation
 * is performed and POST is never blindly repeated.
 */
export async function ensureCloudflareWorkerResource(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    viranAccountId: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerInfrastructureResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_input" };
  }
  if (!validInput(input)) {
    if (typeof input.viranAccountId !== "string" ||
        input.viranAccountId.length === 0 ||
        input.viranAccountId.length > 128 ||
        !/^[A-Za-z0-9_-]+$/.test(input.viranAccountId)) {
      return { ok: false, code: "invalid_viran_account_id" };
    }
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
    return { ok: false, code: "invalid_worker_name" };
  }

  const ownershipTag = cloudflareWorkerOwnershipTag(input.viranAccountId);
  const target = {
    cloudflareAccountId: input.cloudflareAccountId,
    apiToken: input.apiToken,
    workerName: input.workerName
  };

  const before = await inspectExistingWorker(target, ownershipTag, fetcher);
  const beforeResult = resultFromCheck(before);
  if (beforeResult) return beforeResult;

  let postResponse: Response | null = null;
  let postWasAmbiguous = false;
  try {
    postResponse = await fetcher(
      `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/workers`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.apiToken}`,
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          name: input.workerName,
          tags: [ownershipTag],
          subdomain: { enabled: false, previews_enabled: false },
          observability: { enabled: false },
          logpush: false
        }),
        redirect: "error"
      }
    );
  } catch {
    postWasAmbiguous = true;
  }

  if (postResponse) {
    if (postResponse.status === 401) {
      return { ok: false, code: "token_unauthorized" };
    }
    if (postResponse.status === 403) {
      return { ok: false, code: "insufficient_permissions" };
    }
    if (postResponse.status === 404) {
      return { ok: false, code: "account_not_accessible" };
    }
    if (postResponse.status === 429) {
      return { ok: false, code: "rate_limited" };
    }
    if (postResponse.status === 400) {
      return { ok: false, code: "creation_rejected" };
    }
    if (postResponse.status === 409 || postResponse.status >= 500) {
      postWasAmbiguous = true;
    } else if (!postResponse.ok) {
      return { ok: false, code: "cloudflare_api_unavailable" };
    }
  } else {
    postWasAmbiguous = true;
  }

  const after = await inspectExistingWorker(target, ownershipTag, fetcher);
  if (after.kind === "owned") {
    return {
      ok: true,
      value: {
        status: postWasAmbiguous ? "reconciled" : "created",
        worker: after.worker
      }
    };
  }
  if (after.kind === "conflict") {
    return { ok: false, code: "worker_name_conflict" };
  }
  return { ok: false, code: "creation_outcome_unknown" };
}
