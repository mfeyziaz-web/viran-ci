import {
  getCloudflareWorkerScript,
  type CloudflareApiFetch,
  type CloudflareWorkerReadErrorCode
} from "./cloudflare-workers-api";

const API_BASE = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const WORKER_NAME_PATTERN = /^[a-z0-9_][a-z0-9_-]*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DEPLOYMENT_PAGES = 1000;

export type CloudflareWorkerDeploymentErrorCode =
  | CloudflareWorkerReadErrorCode
  | "invalid_viran_account_id"
  | "invalid_worker_id"
  | "invalid_version_id"
  | "invalid_deployment_input"
  | "worker_name_conflict"
  | "deployment_version_conflict"
  | "deployment_creation_rejected"
  | "deployment_outcome_unknown";

export interface CloudflareWorkerDeploymentDetails {
  id: string;
  createdOn: string;
  versionId: string;
  percentage: 100;
  operationMarker: string;
}

export type CloudflareWorkerDeploymentResult =
  | {
      ok: true;
      value: {
        status: "created" | "already_deployed" | "reconciled";
        deployment: CloudflareWorkerDeploymentDetails;
      };
    }
  | { ok: false; code: CloudflareWorkerDeploymentErrorCode };

interface ListedDeployment {
  id: string;
  createdOn: string;
  annotations?: { message?: string };
  versions: Array<{ versionId: string; percentage: number }>;
}

function validInput(input: {
  cloudflareAccountId: string;
  apiToken: string;
  workerName: string;
  workerId: string;
  viranAccountId: string;
  versionId: string;
  operationTag: string;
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
    typeof input.workerId === "string" &&
    input.workerId.length > 0 &&
    input.workerId.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(input.workerId) &&
    typeof input.viranAccountId === "string" &&
    input.viranAccountId.length > 0 &&
    input.viranAccountId.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(input.viranAccountId) &&
    typeof input.versionId === "string" &&
    UUID_PATTERN.test(input.versionId) &&
    typeof input.operationTag === "string" &&
    input.operationTag.length > 0 &&
    new TextEncoder().encode(input.operationTag).byteLength <= 100 &&
    /^[A-Za-z0-9._:-]+$/.test(input.operationTag);
}

function markerFor(operationTag: string): string {
  return `VIRAN deployment operation:${operationTag}`;
}

function parseDeployment(value: unknown): ListedDeployment | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !UUID_PATTERN.test(row.id) ||
      typeof row.created_on !== "string" ||
      !Number.isFinite(Date.parse(row.created_on)) ||
      !Array.isArray(row.versions) || row.versions.length < 1 ||
      row.versions.length > 2) return null;

  const versions: ListedDeployment["versions"] = [];
  for (const item of row.versions) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const version = item as Record<string, unknown>;
    if (typeof version.version_id !== "string" ||
        !UUID_PATTERN.test(version.version_id) ||
        typeof version.percentage !== "number" ||
        !Number.isFinite(version.percentage) ||
        version.percentage < 0.01 || version.percentage > 100) return null;
    versions.push({
      versionId: version.version_id,
      percentage: version.percentage
    });
  }

  let annotations: ListedDeployment["annotations"];
  if (row.annotations !== undefined) {
    if (!row.annotations || typeof row.annotations !== "object" ||
        Array.isArray(row.annotations)) return null;
    const raw = row.annotations as Record<string, unknown>;
    if (raw["workers/message"] !== undefined &&
        typeof raw["workers/message"] !== "string") return null;
    annotations = typeof raw["workers/message"] === "string"
      ? { message: raw["workers/message"] as string }
      : {};
  }

  return {
    id: row.id,
    createdOn: row.created_on,
    versions,
    ...(annotations === undefined ? {} : { annotations })
  };
}

function parseDeploymentPage(value: unknown): {
  deployments: ListedDeployment[];
  totalPages: number;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const envelope = value as Record<string, unknown>;
  if (envelope.success !== true ||
      !envelope.result || typeof envelope.result !== "object" ||
      Array.isArray(envelope.result) ||
      !envelope.result_info || typeof envelope.result_info !== "object" ||
      Array.isArray(envelope.result_info)) return null;

  const resultInfo = envelope.result_info as Record<string, unknown>;
  const totalPages = resultInfo.total_pages;
  if (!Number.isSafeInteger(totalPages) ||
      (totalPages as number) < 1 ||
      (totalPages as number) > MAX_DEPLOYMENT_PAGES) return null;

  const rawDeployments = (envelope.result as Record<string, unknown>).deployments;
  if (!Array.isArray(rawDeployments)) return null;
  const deployments: ListedDeployment[] = [];
  for (const item of rawDeployments) {
    const parsed = parseDeployment(item);
    if (!parsed) return null;
    deployments.push(parsed);
  }
  return { deployments, totalPages: totalPages as number };
}

async function listDeployments(
  accountId: string,
  workerName: string,
  apiToken: string,
  fetcher: CloudflareApiFetch
): Promise<{ ok: true; deployments: ListedDeployment[] } | { ok: false }> {
  const all: ListedDeployment[] = [];
  let expectedPages: number | null = null;
  for (let page = 1; page <= (expectedPages ?? 1); page += 1) {
    let response: Response;
    try {
      response = await fetcher(
        `${API_BASE}/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/deployments?page=${page}&per_page=100`,
        {
          method: "GET",
          headers: {
            authorization: `Bearer ${apiToken}`,
            accept: "application/json"
          },
          redirect: "error"
        }
      );
    } catch {
      return { ok: false };
    }
    if (response.status === 401 || response.status === 403 ||
        response.status === 404 || response.status === 429 ||
        !response.ok) return { ok: false };
    let payload: unknown;
    try {
      payload = await response.json() as unknown;
    } catch {
      return { ok: false };
    }
    const parsed = parseDeploymentPage(payload);
    if (!parsed || (expectedPages !== null &&
        parsed.totalPages !== expectedPages)) return { ok: false };
    expectedPages = parsed.totalPages;
    all.push(...parsed.deployments);
  }
  return { ok: true, deployments: all };
}

function matchingDeployment(
  deployments: ListedDeployment[],
  marker: string,
  versionId: string
): { kind: "none" } | { kind: "match"; deployment: ListedDeployment } |
   { kind: "conflict" } {
  const matches = deployments.filter(item => item.annotations?.message === marker);
  if (matches.length === 0) return { kind: "none" };
  if (matches.length !== 1) return { kind: "conflict" };
  const deployment = matches[0];
  if (deployment.versions.length !== 1 ||
      deployment.versions[0].versionId !== versionId ||
      deployment.versions[0].percentage !== 100) return { kind: "conflict" };
  return { kind: "match", deployment };
}

function toDetails(
  deployment: ListedDeployment,
  marker: string,
  versionId: string
): CloudflareWorkerDeploymentDetails {
  return {
    id: deployment.id,
    createdOn: deployment.createdOn,
    versionId,
    percentage: 100,
    operationMarker: marker
  };
}

/**
 * Promotes one already-uploaded VIRAN version to 100% traffic.
 * This is a separate, explicit mutation. It never uses force=true and never
 * blindly retries an ambiguous POST; the unique annotation is reconciled
 * through the paginated deployment history.
 */
export async function deployCloudflareWorkerVersion(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    workerId: string;
    viranAccountId: string;
    versionId: string;
    operationTag: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerDeploymentResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_deployment_input" };
  }
  if (!validInput(input)) {
    if (typeof input.cloudflareAccountId !== "string" ||
        !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) {
      return { ok: false, code: "invalid_account_id" };
    }
    if (typeof input.apiToken !== "string" || input.apiToken.length === 0 ||
        input.apiToken.trim() !== input.apiToken ||
        /[\u0000-\u0020\u007f]/.test(input.apiToken)) {
      return { ok: false, code: "invalid_api_token" };
    }
    if (typeof input.viranAccountId !== "string" ||
        input.viranAccountId.length === 0 ||
        input.viranAccountId.length > 128 ||
        !/^[A-Za-z0-9_-]+$/.test(input.viranAccountId)) {
      return { ok: false, code: "invalid_viran_account_id" };
    }
    if (typeof input.workerId !== "string" || input.workerId.length === 0 ||
        input.workerId.length > 128 ||
        !/^[A-Za-z0-9_-]+$/.test(input.workerId)) {
      return { ok: false, code: "invalid_worker_id" };
    }
    if (typeof input.versionId !== "string" ||
        !UUID_PATTERN.test(input.versionId)) {
      return { ok: false, code: "invalid_version_id" };
    }
    return { ok: false, code: "invalid_deployment_input" };
  }

  const owned = await getCloudflareWorkerScript({
    cloudflareAccountId: input.cloudflareAccountId,
    apiToken: input.apiToken,
    workerName: input.workerName
  }, fetcher);
  if (!owned.ok) return { ok: false, code: owned.code };
  if (owned.value.workerId !== input.workerId ||
      !owned.value.tags.includes(`viran-managed-v1:${input.viranAccountId}`)) {
    return { ok: false, code: "worker_name_conflict" };
  }

  const marker = markerFor(input.operationTag);
  const before = await listDeployments(
    input.cloudflareAccountId, input.workerName, input.apiToken, fetcher
  );
  if (!before.ok) return { ok: false, code: "cloudflare_api_unavailable" };
  const existing = matchingDeployment(before.deployments, marker, input.versionId);
  if (existing.kind === "conflict") {
    return { ok: false, code: "deployment_version_conflict" };
  }
  if (existing.kind === "match") {
    return {
      ok: true,
      value: {
        status: "already_deployed",
        deployment: toDetails(existing.deployment, marker, input.versionId)
      }
    };
  }

  let postResponse: Response;
  let ambiguous = false;
  try {
    postResponse = await fetcher(
      `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/scripts/${encodeURIComponent(input.workerName)}/deployments`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.apiToken}`,
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          strategy: "percentage",
          versions: [{ percentage: 100, version_id: input.versionId }],
          annotations: { "workers/message": marker }
        }),
        redirect: "error"
      }
    );
  } catch {
    ambiguous = true;
  }

  if (!ambiguous) {
    if (postResponse!.status === 401) return { ok: false, code: "token_unauthorized" };
    if (postResponse!.status === 403) return { ok: false, code: "insufficient_permissions" };
    if (postResponse!.status === 404) return { ok: false, code: "worker_not_found" };
    if (postResponse!.status === 429) return { ok: false, code: "rate_limited" };
    if (postResponse!.status === 400) {
      return { ok: false, code: "deployment_creation_rejected" };
    }
    if (postResponse!.status === 409 || postResponse!.status >= 500) {
      ambiguous = true;
    } else if (!postResponse!.ok) {
      return { ok: false, code: "cloudflare_api_unavailable" };
    }
  }

  const after = await listDeployments(
    input.cloudflareAccountId, input.workerName, input.apiToken, fetcher
  );
  if (!after.ok) return { ok: false, code: "deployment_outcome_unknown" };
  const reconciled = matchingDeployment(after.deployments, marker, input.versionId);
  if (reconciled.kind === "conflict") {
    return { ok: false, code: "deployment_version_conflict" };
  }
  if (reconciled.kind === "none") {
    return { ok: false, code: "deployment_outcome_unknown" };
  }

  return {
    ok: true,
    value: {
      status: ambiguous ? "reconciled" : "created",
      deployment: toDetails(reconciled.deployment, marker, input.versionId)
    }
  };
}


export type CloudflareWorkerDeploymentReconciliationResult =
  | {
      ok: true;
      value:
        | { status: "found"; deployment: CloudflareWorkerDeploymentDetails }
        | { status: "not_found" };
    }
  | { ok: false; code: CloudflareWorkerDeploymentErrorCode };

/**
 * Read-only reconciliation for a previously ambiguous deployment operation.
 * Unlike deployCloudflareWorkerVersion, this function never issues a POST.
 * A missing marker remains not_found so callers can retain the operation lock
 * and retry reconciliation later instead of risking a duplicate deployment.
 */
export async function reconcileCloudflareWorkerDeployment(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    workerId: string;
    viranAccountId: string;
    versionId: string;
    operationTag: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerDeploymentReconciliationResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_deployment_input" };
  }
  if (!validInput(input)) {
    return { ok: false, code: "invalid_deployment_input" };
  }

  const owned = await getCloudflareWorkerScript({
    cloudflareAccountId: input.cloudflareAccountId,
    apiToken: input.apiToken,
    workerName: input.workerName
  }, fetcher);
  if (!owned.ok) return { ok: false, code: owned.code };
  if (owned.value.workerId !== input.workerId ||
      !owned.value.tags.includes(`viran-managed-v1:${input.viranAccountId}`)) {
    return { ok: false, code: "worker_name_conflict" };
  }

  const marker = markerFor(input.operationTag);
  const history = await listDeployments(
    input.cloudflareAccountId, input.workerName, input.apiToken, fetcher
  );
  if (!history.ok) {
    return { ok: false, code: "cloudflare_api_unavailable" };
  }

  const match = matchingDeployment(history.deployments, marker, input.versionId);
  if (match.kind === "conflict") {
    return { ok: false, code: "deployment_version_conflict" };
  }
  if (match.kind === "none") {
    return { ok: true, value: { status: "not_found" } };
  }
  return {
    ok: true,
    value: {
      status: "found",
      deployment: toDetails(match.deployment, marker, input.versionId)
    }
  };
}
