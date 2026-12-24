import {
  getCloudflareWorkerScript,
  type CloudflareApiFetch,
  type CloudflareWorkerReadErrorCode
} from "./cloudflare-workers-api";

const API_BASE = "https://api.cloudflare.com/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const WORKER_NAME_PATTERN = /^[a-z0-9_][a-z0-9_-]*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface CloudflareWorkerVersionModule {
  name: string;
  contentType: "application/javascript+module" | "text/plain";
  contentBase64: string;
}

export type CloudflareWorkerVersionErrorCode =
  | CloudflareWorkerReadErrorCode
  | "invalid_viran_account_id"
  | "invalid_worker_id"
  | "worker_name_conflict"
  | "invalid_version_input"
  | "version_tag_conflict"
  | "version_creation_rejected"
  | "version_outcome_unknown";

export interface CloudflareWorkerVersionDetails {
  id: string;
  number: number;
  createdOn: string;
  tag: string;
  contentFingerprint: string;
}

export type CloudflareWorkerVersionResult =
  | {
      ok: true;
      value: {
        status: "created" | "already_uploaded" | "reconciled";
        version: CloudflareWorkerVersionDetails;
      };
    }
  | { ok: false; code: CloudflareWorkerVersionErrorCode };

interface ListedVersion {
  id: string;
  number: number;
  createdOn: string;
  tag?: string;
  message?: string;
}

function validInput(input: {
  cloudflareAccountId: string;
  apiToken: string;
  workerName: string;
  workerId: string;
  viranAccountId: string;
  operationTag: string;
  mainModule: string;
  modules: CloudflareWorkerVersionModule[];
}): boolean {
  if (typeof input.cloudflareAccountId !== "string" ||
      !ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId)) return false;
  if (typeof input.apiToken !== "string" || input.apiToken.length === 0 ||
      input.apiToken.trim() !== input.apiToken ||
      /[\u0000-\u0020\u007f]/.test(input.apiToken)) return false;
  if (typeof input.workerName !== "string" || input.workerName.length === 0 ||
      input.workerName.length > 63 || !WORKER_NAME_PATTERN.test(input.workerName)) return false;
  if (typeof input.workerId !== "string" || input.workerId.length === 0 ||
      input.workerId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(input.workerId)) return false;
  if (typeof input.viranAccountId !== "string" || input.viranAccountId.length === 0 ||
      input.viranAccountId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(input.viranAccountId)) return false;
  if (typeof input.operationTag !== "string" || input.operationTag.length === 0 ||
      new TextEncoder().encode(input.operationTag).byteLength > 100 ||
      !/^[A-Za-z0-9._:-]+$/.test(input.operationTag)) return false;
  if (typeof input.mainModule !== "string" || input.mainModule.length === 0 ||
      input.mainModule.length > 256 || input.mainModule.startsWith("/") ||
      input.mainModule.includes("..") || /[\\\u0000-\u0020]/.test(input.mainModule)) return false;
  if (!Array.isArray(input.modules) || input.modules.length === 0 ||
      input.modules.length > 100) return false;

  const names = new Set<string>();
  let totalEncodedBytes = 0;
  let mainFound = false;
  for (const module of input.modules) {
    if (!module || typeof module !== "object" ||
        typeof module.name !== "string" || module.name.length === 0 ||
        module.name.length > 256 || module.name.startsWith("/") ||
        module.name.includes("..") || /[\\\u0000-\u0020]/.test(module.name) ||
        names.has(module.name)) return false;
    if (module.contentType !== "application/javascript+module" &&
        module.contentType !== "text/plain") return false;
    if (typeof module.contentBase64 !== "string" ||
        module.contentBase64.length === 0 ||
        !BASE64_PATTERN.test(module.contentBase64)) return false;
    try {
      if (btoa(atob(module.contentBase64)) !== module.contentBase64) return false;
    } catch {
      return false;
    }
    totalEncodedBytes += module.contentBase64.length;
    if (totalEncodedBytes > 8 * 1024 * 1024) return false;
    names.add(module.name);
    if (module.name === input.mainModule &&
        module.contentType === "application/javascript+module") mainFound = true;
  }
  return mainFound;
}

function parseListedVersions(value: unknown): { versions: ListedVersion[]; totalPages: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const envelope = value as Record<string, unknown>;
  if (envelope.success !== true || !Array.isArray(envelope.result) ||
      !envelope.result_info || typeof envelope.result_info !== "object" ||
      Array.isArray(envelope.result_info)) return null;
  const resultInfo = envelope.result_info as Record<string, unknown>;
  if (!Number.isSafeInteger(resultInfo.total_pages) ||
      (resultInfo.total_pages as number) < 1 ||
      (resultInfo.total_pages as number) > 1000) return null;
  const versions: ListedVersion[] = [];
  for (const item of envelope.result) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || !UUID_PATTERN.test(row.id) ||
        !Number.isSafeInteger(row.number) || (row.number as number) < 1 ||
        typeof row.created_on !== "string") return null;
    let tag: string | undefined;
    let message: string | undefined;
    if (row.annotations !== undefined) {
      if (!row.annotations || typeof row.annotations !== "object" ||
          Array.isArray(row.annotations)) return null;
      const annotations = row.annotations as Record<string, unknown>;
      if (annotations["workers/tag"] !== undefined &&
          typeof annotations["workers/tag"] !== "string") return null;
      if (annotations["workers/message"] !== undefined &&
          typeof annotations["workers/message"] !== "string") return null;
      tag = annotations["workers/tag"] as string | undefined;
      message = annotations["workers/message"] as string | undefined;
    }
    versions.push({
      id: row.id,
      number: row.number as number,
      createdOn: row.created_on,
      ...(tag === undefined ? {} : { tag }),
      ...(message === undefined ? {} : { message })
    });
  }
  return { versions, totalPages: resultInfo.total_pages as number };
}

function findVersionByOperationTag(
  versions: ListedVersion[],
  operationTag: string
): { kind: "none" } | { kind: "match"; version: ListedVersion } | { kind: "conflict" } {
  const matches = versions.filter(version => version.tag === operationTag);
  if (matches.length === 0) return { kind: "none" };
  if (matches.length !== 1) return { kind: "conflict" };
  return { kind: "match", version: matches[0] };
}

function toVersionDetails(
  version: ListedVersion,
  operationTag: string,
  fingerprint: string
): CloudflareWorkerVersionDetails {
  return {
    id: version.id,
    number: version.number,
    createdOn: version.createdOn,
    tag: operationTag,
    contentFingerprint: fingerprint
  };
}

export async function fingerprintCloudflareWorkerVersionModules(
  mainModule: string,
  modules: CloudflareWorkerVersionModule[]
): Promise<string> {
  const canonical = [...modules]
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .map(module => ({
      name: module.name,
      contentType: module.contentType,
      contentBase64: module.contentBase64
    }));
  const bytes = new TextEncoder().encode(JSON.stringify({ mainModule, modules: canonical }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function readVersions(
  cloudflareAccountId: string,
  workerId: string,
  apiToken: string,
  fetcher: CloudflareApiFetch
): Promise<{ ok: true; versions: ListedVersion[] } | { ok: false }> {
  const allVersions: ListedVersion[] = [];
  let expectedTotalPages: number | null = null;

  for (let page = 1; page <= (expectedTotalPages ?? 1); page += 1) {
    let response: Response;
    try {
      response = await fetcher(
        `${API_BASE}/accounts/${cloudflareAccountId}/workers/workers/${encodeURIComponent(workerId)}/versions?page=${page}&per_page=100`,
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
    if (!response.ok) return { ok: false };
    let payload: unknown;
    try {
      payload = await response.json() as unknown;
    } catch {
      return { ok: false };
    }
    const parsed = parseListedVersions(payload);
    if (!parsed || (expectedTotalPages !== null &&
        parsed.totalPages !== expectedTotalPages)) return { ok: false };
    expectedTotalPages = parsed.totalPages;
    allVersions.push(...parsed.versions);
  }

  return { ok: true, versions: allVersions };
}


export type CloudflareWorkerVersionReconciliationResult =
  | { ok: true; status: "found"; version: CloudflareWorkerVersionDetails }
  | { ok: true; status: "not_found" }
  | { ok: false; code: CloudflareWorkerVersionErrorCode };

/**
 * Read-only reconciliation for an ambiguous version upload. It verifies
 * Worker ownership and matches both the immutable operation tag and the
 * SHA-256 fingerprint persisted with the D1 operation. It never POSTs.
 */
export async function reconcileCloudflareWorkerVersion(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    workerId: string;
    viranAccountId: string;
    operationTag: string;
    contentFingerprint: string;
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerVersionReconciliationResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_version_input" };
  }
  if (!ACCOUNT_ID_PATTERN.test(input.cloudflareAccountId) ||
      typeof input.apiToken !== "string" || input.apiToken.length === 0 ||
      typeof input.workerName !== "string" || !WORKER_NAME_PATTERN.test(input.workerName) ||
      typeof input.workerId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.workerId) ||
      typeof input.viranAccountId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.viranAccountId) ||
      typeof input.operationTag !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(input.operationTag) ||
      typeof input.contentFingerprint !== "string" || !/^[0-9a-f]{64}$/.test(input.contentFingerprint)) {
    return { ok: false, code: "invalid_version_input" };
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

  const listed = await readVersions(
    input.cloudflareAccountId, input.workerId, input.apiToken, fetcher
  );
  if (!listed.ok) return { ok: false, code: "cloudflare_api_unavailable" };

  const match = findVersionByOperationTag(listed.versions, input.operationTag);
  if (match.kind === "conflict") return { ok: false, code: "version_tag_conflict" };
  if (match.kind === "none") return { ok: true, status: "not_found" };
  const expectedMessage = `VIRAN managed version sha256:${input.contentFingerprint}`;
  if (match.version.message !== expectedMessage) return { ok: false, code: "version_tag_conflict" };

  return {
    ok: true,
    status: "found",
    version: toVersionDetails(match.version, input.operationTag, input.contentFingerprint)
  };
}

/**
 * Uploads a Worker Version without deploying it. The Worker must already be
 * a VIRAN-owned Worker Resource. The API request always sends deploy=false.
 *
 * The operationTag is an idempotency marker stored in workers/tag. After an
 * ambiguous POST, the service reads the version list and reconciles by tag
 * and content fingerprint; it never blindly repeats the POST.
 */
export async function createCloudflareWorkerVersion(
  input: {
    cloudflareAccountId: string;
    apiToken: string;
    workerName: string;
    workerId: string;
    viranAccountId: string;
    operationTag: string;
    mainModule: string;
    modules: CloudflareWorkerVersionModule[];
  },
  fetcher: CloudflareApiFetch = fetch
): Promise<CloudflareWorkerVersionResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, code: "invalid_version_input" };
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
    if (typeof input.apiToken !== "string" || input.apiToken.length === 0 ||
        input.apiToken.trim() !== input.apiToken ||
        /[\u0000-\u0020\u007f]/.test(input.apiToken)) {
      return { ok: false, code: "invalid_api_token" };
    }
    if (typeof input.workerId !== "string" || input.workerId.length === 0 ||
        input.workerId.length > 128 || !/^[A-Za-z0-9_-]+$/.test(input.workerId)) {
      return { ok: false, code: "invalid_worker_id" };
    }
    return { ok: false, code: "invalid_version_input" };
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

  const fingerprint = await fingerprintCloudflareWorkerVersionModules(input.mainModule, input.modules);
  const expectedMessage = `VIRAN managed version sha256:${fingerprint}`;
  const existing = await readVersions(
    input.cloudflareAccountId,
    input.workerId,
    input.apiToken,
    fetcher
  );
  if (!existing.ok) return { ok: false, code: "cloudflare_api_unavailable" };

  const match = findVersionByOperationTag(existing.versions, input.operationTag);
  if (match.kind === "conflict") {
    return { ok: false, code: "version_tag_conflict" };
  }
  if (match.kind === "match") {
    if (match.version.message !== expectedMessage) {
      return { ok: false, code: "version_tag_conflict" };
    }
    return {
      ok: true,
      value: {
        status: "already_uploaded",
        version: toVersionDetails(match.version, input.operationTag, fingerprint)
      }
    };
  }

  let postResponse: Response | null = null;
  let ambiguous = false;
  try {
    postResponse = await fetcher(
      `${API_BASE}/accounts/${input.cloudflareAccountId}/workers/workers/${encodeURIComponent(input.workerId)}/versions?deploy=false`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.apiToken}`,
          accept: "application/json",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          main_module: input.mainModule,
          modules: input.modules.map(module => ({
            name: module.name,
            content_type: module.contentType,
            content_base64: module.contentBase64
          })),
          annotations: {
            "workers/tag": input.operationTag,
            "workers/message": expectedMessage,
            "workers/triggered_by": "viran-infrastructure-provider"
          }
        }),
        redirect: "error"
      }
    );
  } catch {
    ambiguous = true;
  }

  if (postResponse) {
    if (postResponse.status === 401) return { ok: false, code: "token_unauthorized" };
    if (postResponse.status === 403) return { ok: false, code: "insufficient_permissions" };
    if (postResponse.status === 404) return { ok: false, code: "worker_not_found" };
    if (postResponse.status === 429) return { ok: false, code: "rate_limited" };
    if (postResponse.status === 400) return { ok: false, code: "version_creation_rejected" };
    if (postResponse.status === 409 || postResponse.status >= 500) ambiguous = true;
    else if (!postResponse.ok) return { ok: false, code: "cloudflare_api_unavailable" };
  } else {
    ambiguous = true;
  }

  const reconciled = await readVersions(
    input.cloudflareAccountId,
    input.workerId,
    input.apiToken,
    fetcher
  );
  if (!reconciled.ok) return { ok: false, code: "version_outcome_unknown" };
  const created = findVersionByOperationTag(reconciled.versions, input.operationTag);
  if (created.kind === "conflict") return { ok: false, code: "version_tag_conflict" };
  if (created.kind === "none") return { ok: false, code: "version_outcome_unknown" };
  if (created.version.message !== expectedMessage) {
    return { ok: false, code: "version_tag_conflict" };
  }

  return {
    ok: true,
    value: {
      status: ambiguous ? "reconciled" : "created",
      version: toVersionDetails(created.version, input.operationTag, fingerprint)
    }
  };
}
