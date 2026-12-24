export interface DataPlaneProvisioningJournalBindings {
  DB: D1Database;
}

export type DataPlaneProvisioningBindingKind =
  | "secret_text"
  | "secret_key"
  | "durable_object";

export type DataPlaneProvisioningStepStatus =
  | "planned"
  | "applying"
  | "applied"
  | "outcome_unknown"
  | "failed";

export interface DataPlaneProvisioningStepInput {
  bindingName: string;
  bindingKind: DataPlaneProvisioningBindingKind;
  desiredValueSha256?: string | null;
}

export interface CreateDataPlaneProvisioningJournalInput {
  operationId: string;
  sourceInstanceId: string;
  workerId: string;
  nowMs: number;
  steps: DataPlaneProvisioningStepInput[];
}

export type ProvisioningJournalResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string };

export interface DataPlaneProvisioningJournalStep {
  operationId: string;
  bindingName: string;
  sourceInstanceId: string;
  workerId: string;
  bindingKind: DataPlaneProvisioningBindingKind;
  desiredValueSha256: string | null;
  status: DataPlaneProvisioningStepStatus;
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  lastAttemptAt: number | null;
  appliedAt: number | null;
  reconciledAt: number | null;
  lastResultCode: string | null;
}

interface JournalRow {
  operation_id: string;
  binding_name: string;
  source_instance_id: string;
  worker_id: string;
  binding_kind: DataPlaneProvisioningBindingKind;
  desired_value_sha256: string | null;
  status: DataPlaneProvisioningStepStatus;
  attempt_count: number;
  created_at: number;
  updated_at: number;
  last_attempt_at: number | null;
  applied_at: number | null;
  reconciled_at: number | null;
  last_result_code: string | null;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const BINDING_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const MAX_STEPS = 32;
const MAX_ATTEMPTS = 10;

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function mapRow(row: JournalRow): DataPlaneProvisioningJournalStep {
  return {
    operationId: row.operation_id,
    bindingName: row.binding_name,
    sourceInstanceId: row.source_instance_id,
    workerId: row.worker_id,
    bindingKind: row.binding_kind,
    desiredValueSha256: row.desired_value_sha256,
    status: row.status,
    attemptCount: row.attempt_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAttemptAt: row.last_attempt_at,
    appliedAt: row.applied_at,
    reconciledAt: row.reconciled_at,
    lastResultCode: row.last_result_code
  };
}

function validSteps(steps: DataPlaneProvisioningStepInput[]): boolean {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_STEPS) return false;
  const names = new Set<string>();
  for (const step of steps) {
    if (!step || typeof step !== "object" ||
        typeof step.bindingName !== "string" ||
        !BINDING_PATTERN.test(step.bindingName) ||
        names.has(step.bindingName) ||
        !["secret_text", "secret_key", "durable_object"].includes(step.bindingKind)) {
      return false;
    }
    names.add(step.bindingName);
    const hash = step.desiredValueSha256 ?? null;
    if (hash !== null && (typeof hash !== "string" || !HASH_PATTERN.test(hash))) return false;
    if (step.bindingKind === "durable_object" && hash !== null) return false;
  }
  return true;
}

/**
 * Creates a value-free journal. Only SHA-256 digests of desired values may be
 * stored; secret text and private-key bytes are never accepted by this API.
 */
export async function createDataPlaneProvisioningJournal(
  env: DataPlaneProvisioningJournalBindings,
  input: CreateDataPlaneProvisioningJournalInput
): Promise<ProvisioningJournalResult<DataPlaneProvisioningJournalStep[]>> {
  if (!input || !ID_PATTERN.test(input.operationId) ||
      !ID_PATTERN.test(input.sourceInstanceId) || !ID_PATTERN.test(input.workerId) ||
      !validTimestamp(input.nowMs) || !validSteps(input.steps)) {
    return { ok: false, code: "invalid_input" };
  }

  const statements = input.steps.map(step => env.DB.prepare(`
    INSERT OR IGNORE INTO data_plane_provisioning_journal (
      operation_id, binding_name, source_instance_id, worker_id,
      binding_kind, desired_value_sha256, status, attempt_count,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'planned', 0, ?, ?)
  `).bind(
    input.operationId,
    step.bindingName,
    input.sourceInstanceId,
    input.workerId,
    step.bindingKind,
    step.desiredValueSha256 ?? null,
    input.nowMs,
    input.nowMs
  ));

  try {
    await env.DB.batch(statements);
    const result = await env.DB.prepare(`
      SELECT * FROM data_plane_provisioning_journal
       WHERE operation_id = ?
       ORDER BY binding_name
    `).bind(input.operationId).all<JournalRow>();
    const rows = result.results ?? [];
    if (rows.length !== input.steps.length) {
      return { ok: false, code: "idempotency_conflict" };
    }
    const expected = new Map(input.steps.map(step => [
      step.bindingName,
      { ...step, desiredValueSha256: step.desiredValueSha256 ?? null }
    ]));
    for (const row of rows) {
      const step = expected.get(row.binding_name);
      if (!step ||
          row.source_instance_id !== input.sourceInstanceId ||
          row.worker_id !== input.workerId ||
          row.binding_kind !== step.bindingKind ||
          row.desired_value_sha256 !== step.desiredValueSha256) {
        return { ok: false, code: "idempotency_conflict" };
      }
    }
    return { ok: true, value: rows.map(mapRow) };
  } catch {
    return { ok: false, code: "journal_not_committed" };
  }
}

/** Claims one step using a compare-and-set update before any provider request. */
export async function claimDataPlaneProvisioningStep(
  env: DataPlaneProvisioningJournalBindings,
  input: { operationId: string; bindingName: string; nowMs: number }
): Promise<ProvisioningJournalResult<DataPlaneProvisioningJournalStep>> {
  if (!input || !ID_PATTERN.test(input.operationId) ||
      typeof input.bindingName !== "string" || !BINDING_PATTERN.test(input.bindingName) ||
      !validTimestamp(input.nowMs)) {
    return { ok: false, code: "invalid_input" };
  }
  try {
    const result = await env.DB.prepare(`
      UPDATE data_plane_provisioning_journal
         SET status = 'applying',
             attempt_count = attempt_count + 1,
             last_attempt_at = ?,
             updated_at = ?,
             last_result_code = NULL
       WHERE operation_id = ?
         AND binding_name = ?
         AND status IN ('planned','failed')
         AND attempt_count < ?
    `).bind(input.nowMs, input.nowMs, input.operationId, input.bindingName, MAX_ATTEMPTS).run();
    if (!result.success || result.meta.changes !== 1) {
      return { ok: false, code: "step_not_claimable" };
    }
    const row = await env.DB.prepare(`
      SELECT * FROM data_plane_provisioning_journal
       WHERE operation_id = ? AND binding_name = ?
    `).bind(input.operationId, input.bindingName).first<JournalRow>();
    return row
      ? { ok: true, value: mapRow(row) }
      : { ok: false, code: "journal_step_not_found" };
  } catch {
    return { ok: false, code: "journal_update_failed" };
  }
}

/** Records the provider outcome. Ambiguous outcomes are never made retryable. */
export async function recordDataPlaneProvisioningOutcome(
  env: DataPlaneProvisioningJournalBindings,
  input: {
    operationId: string;
    bindingName: string;
    outcome: "applied" | "outcome_unknown" | "failed";
    resultCode: string;
    nowMs: number;
  }
): Promise<ProvisioningJournalResult<DataPlaneProvisioningJournalStep>> {
  if (!input || !ID_PATTERN.test(input.operationId) ||
      typeof input.bindingName !== "string" || !BINDING_PATTERN.test(input.bindingName) ||
      !["applied", "outcome_unknown", "failed"].includes(input.outcome) ||
      !/^[a-z][a-z0-9_]{0,95}$/.test(input.resultCode) ||
      !validTimestamp(input.nowMs)) {
    return { ok: false, code: "invalid_input" };
  }
  try {
    const result = await env.DB.prepare(`
      UPDATE data_plane_provisioning_journal
         SET status = ?,
             applied_at = CASE WHEN ? = 'applied' THEN ? ELSE NULL END,
             updated_at = ?,
             last_result_code = ?
       WHERE operation_id = ? AND binding_name = ? AND status = 'applying'
    `).bind(
      input.outcome, input.outcome, input.nowMs, input.nowMs,
      input.resultCode, input.operationId, input.bindingName
    ).run();
    if (!result.success || result.meta.changes !== 1) {
      return { ok: false, code: "step_not_applying" };
    }
    const row = await env.DB.prepare(`
      SELECT * FROM data_plane_provisioning_journal
       WHERE operation_id = ? AND binding_name = ?
    `).bind(input.operationId, input.bindingName).first<JournalRow>();
    return row
      ? { ok: true, value: mapRow(row) }
      : { ok: false, code: "journal_step_not_found" };
  } catch {
    return { ok: false, code: "journal_update_failed" };
  }
}

/**
 * A write-only Secret's metadata can confirm absence, but cannot prove that a
 * present binding contains the desired value. Reconciliation therefore only
 * releases an outcome_unknown step back to planned after confirmed absence.
 * A successful provider write is recorded through recordDataPlaneProvisioningOutcome.
 */
export async function reconcileDataPlaneProvisioningStep(
  env: DataPlaneProvisioningJournalBindings,
  input: {
    operationId: string;
    bindingName: string;
    observation: "confirmed_absent";
    nowMs: number;
  }
): Promise<ProvisioningJournalResult<DataPlaneProvisioningJournalStep>> {
  if (!input || !ID_PATTERN.test(input.operationId) ||
      typeof input.bindingName !== "string" || !BINDING_PATTERN.test(input.bindingName) ||
      input.observation !== "confirmed_absent" ||
      !validTimestamp(input.nowMs)) {
    return { ok: false, code: "invalid_input" };
  }
  try {
    const result = await env.DB.prepare(`
      UPDATE data_plane_provisioning_journal
         SET status = 'planned',
             applied_at = NULL,
             reconciled_at = ?,
             updated_at = ?,
             last_result_code = 'confirmed_absent'
       WHERE operation_id = ? AND binding_name = ?
         AND status = 'outcome_unknown'
    `).bind(
      input.nowMs, input.nowMs, input.operationId, input.bindingName
    ).run();
    if (!result.success || result.meta.changes !== 1) {
      return { ok: false, code: "step_not_awaiting_reconciliation" };
    }
    const row = await env.DB.prepare(`
      SELECT * FROM data_plane_provisioning_journal
       WHERE operation_id = ? AND binding_name = ?
    `).bind(input.operationId, input.bindingName).first<JournalRow>();
    return row
      ? { ok: true, value: mapRow(row) }
      : { ok: false, code: "journal_step_not_found" };
  } catch {
    return { ok: false, code: "journal_update_failed" };
  }
}
