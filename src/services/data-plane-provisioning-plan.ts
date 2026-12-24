import type { DataPlaneRuntimeTrustManifest } from "./data-plane-runtime-trust-manifest";
import {
  createDataPlaneProvisioningJournal,
  type DataPlaneProvisioningJournalStep,
  type DataPlaneProvisioningStepInput,
  type ProvisioningJournalResult
} from "./data-plane-provisioning-journal";

const SECRET_TEXT_NAMES = new Set([
  "VIRAN_DP_PROVISIONER_ID",
  "VIRAN_DP_PROVISIONER_KEY_ID",
  "VIRAN_DP_PROVISIONER_PUBLIC_KEY",
  "VIRAN_DP_AUDIENCE_WORKER_ID",
  "VIRAN_DP_SOURCE_INSTANCE_ID",
  "VIRAN_DP_WORKER_SIGNING_KEY_ID",
  "VIRAN_DP_WORKER_SIGNING_KEY_VERSION"
]);
const SECRET_KEY_NAME = /^VIRAN_DP_SK_[A-F0-9]{32}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export interface PrepareDataPlaneProvisioningInput {
  operationId: string;
  sourceInstanceId: string;
  workerId: string;
  nowMs: number;
  manifest: DataPlaneRuntimeTrustManifest;
}

export type PrepareDataPlaneProvisioningResult =
  | { ok: true; value: DataPlaneProvisioningJournalStep[] }
  | {
      ok: false;
      code:
        | "invalid_input"
        | "invalid_manifest"
        | "manifest_identity_mismatch"
        | "manifest_digest_failed"
        | "journal_not_committed"
        | "idempotency_conflict";
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validManifest(
  manifest: DataPlaneRuntimeTrustManifest
): boolean {
  if (!isRecord(manifest) ||
      !Array.isArray(manifest.secretTextBindings) ||
      !Array.isArray(manifest.secretKeyBindings) ||
      !Array.isArray(manifest.durableObjectBindings) ||
      manifest.secretTextBindings.length !== SECRET_TEXT_NAMES.size ||
      manifest.secretKeyBindings.length !== 1 ||
      manifest.durableObjectBindings.length !== 1) return false;

  const seen = new Set<string>();
  for (const binding of manifest.secretTextBindings) {
    if (!isRecord(binding) ||
        typeof binding.name !== "string" ||
        !SECRET_TEXT_NAMES.has(binding.name) ||
        seen.has(binding.name) ||
        typeof binding.text !== "string" ||
        binding.text.length === 0 ||
        /[\u0000-\u001f\u007f]/.test(binding.text) ||
        new TextEncoder().encode(binding.text).byteLength > 4096) return false;
    seen.add(binding.name);
  }
  if (seen.size !== SECRET_TEXT_NAMES.size) return false;

  const key = manifest.secretKeyBindings[0];
  if (!isRecord(key) ||
      typeof key.name !== "string" ||
      !SECRET_KEY_NAME.test(key.name) ||
      key.algorithm !== "Ed25519" ||
      key.format !== "pkcs8" ||
      !Array.isArray(key.usages) ||
      key.usages.length !== 1 ||
      key.usages[0] !== "sign") return false;

  const durableObject = manifest.durableObjectBindings[0];
  if (!isRecord(durableObject) ||
      durableObject.name !== "PROVISIONER_REPLAY" ||
      durableObject.className !== "ProvisionerReplayDO") return false;

  return true;
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return toHex(digest);
}

/**
 * Validates a trust manifest, fingerprints each Secret Text value, and
 * durably records all required binding steps before any provider mutation.
 *
 * The returned journal rows contain digests and binding metadata only.
 * This function deliberately performs no Cloudflare API calls.
 */
export async function prepareDataPlaneProvisioning(
  env: { DB: D1Database },
  input: PrepareDataPlaneProvisioningInput
): Promise<PrepareDataPlaneProvisioningResult> {
  if (!input ||
      !ID_PATTERN.test(input.operationId) ||
      !ID_PATTERN.test(input.sourceInstanceId) ||
      !ID_PATTERN.test(input.workerId) ||
      !Number.isSafeInteger(input.nowMs) ||
      input.nowMs < 0) {
    return { ok: false, code: "invalid_input" };
  }
  if (!validManifest(input.manifest)) {
    return { ok: false, code: "invalid_manifest" };
  }

  const values = new Map(
    input.manifest.secretTextBindings.map(binding => [binding.name, binding.text])
  );
  if (values.get("VIRAN_DP_SOURCE_INSTANCE_ID") !== input.sourceInstanceId ||
      values.get("VIRAN_DP_AUDIENCE_WORKER_ID") !== input.workerId) {
    return { ok: false, code: "manifest_identity_mismatch" };
  }

  let steps: DataPlaneProvisioningStepInput[];
  try {
    steps = await Promise.all([
      ...input.manifest.secretTextBindings.map(async binding => ({
        bindingName: binding.name,
        bindingKind: "secret_text" as const,
        desiredValueSha256: await sha256Hex(binding.text)
      })),
      Promise.resolve({
        bindingName: input.manifest.secretKeyBindings[0].name,
        bindingKind: "secret_key" as const
      }),
      Promise.resolve({
        bindingName: input.manifest.durableObjectBindings[0].name,
        bindingKind: "durable_object" as const
      })
    ]);
  } catch {
    return { ok: false, code: "manifest_digest_failed" };
  }

  const journal: ProvisioningJournalResult<DataPlaneProvisioningJournalStep[]> =
    await createDataPlaneProvisioningJournal(env, {
      operationId: input.operationId,
      sourceInstanceId: input.sourceInstanceId,
      workerId: input.workerId,
      nowMs: input.nowMs,
      steps
    });

  if (!journal.ok) {
    return {
      ok: false,
      code: journal.code === "idempotency_conflict"
        ? "idempotency_conflict"
        : "journal_not_committed"
    };
  }
  return { ok: true, value: journal.value };
}
