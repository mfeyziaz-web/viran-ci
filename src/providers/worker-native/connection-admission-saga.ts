import type { ConnectionRecord } from "./connection-coordinator-model";
import type {
  QuotaAdmission,
  QuotaLedgerState,
  QuotaResult,
  QuotaSession
} from "./quota-ledger-model";

export type AdmissionSagaRequest = {
  requestId: string;
  workerId: string;
  assignmentId: string;
  subscriptionId: string;
  connectionId: string;
  quotaSessionId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
  grantId: string;
  requestedBytes: number;
  nowMs: number;
  pendingExpiresAtMs: number;
  fencingToken: number;
  grantIssuedAtMs: number;
  grantExpiresAtMs: number;
  grantReportingCutoffAtMs: number;
  leaseExpiresAtMs: number;
};

type CoordinatorResult =
  | { ok: true; value: ConnectionRecord; replayed: boolean }
  | { ok: false; code: string };

export interface ConnectionAdmissionCoordinator {
  reserve(input: {
    connectionId: string;
    assignmentId: string;
    subscriptionId: string;
    quotaSessionId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    commandId: string;
    payloadHash: string;
    nowMs: number;
    pendingExpiresAtMs: number;
    fencingToken: number;
  }): Promise<CoordinatorResult>;
  activate(input: {
    connectionId: string;
    commandId: string;
    payloadHash: string;
    fencingToken: number;
    nowMs: number;
    leaseExpiresAtMs: number;
  }): Promise<CoordinatorResult>;
  abortPending(input: {
    connectionId: string;
    commandId: string;
    payloadHash: string;
    fencingToken: number;
    abortEvidenceId: string;
    abortedAtMs: number;
    relayHandoff: "not_started";
  }): Promise<CoordinatorResult>;
  getConnection(connectionId: string): Promise<ConnectionRecord | null>;
}

export interface ConnectionAdmissionQuotaLedger {
  admitSession(input: {
    sessionId: string;
    assignmentId: string;
    workerId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    grantId: string;
    requestedBytes: number;
    nowMs: number;
    issuedAtMs: number;
    expiresAtMs: number;
    reportingCutoffAtMs: number;
  }): Promise<QuotaResult<QuotaAdmission>>;
  getState(): Promise<QuotaLedgerState | null>;
  closeSession(sessionId: string): Promise<QuotaResult<QuotaSession>>;
}

export type AdmissionSagaResult =
  | { status: "admitted"; connection: ConnectionRecord; quota: QuotaAdmission; replayed: boolean }
  | { status: "aborted"; code: string; connection: ConnectionRecord }
  | { status: "rejected"; code: string }
  | { status: "uncertain"; stage: string; code: string };

function validId(value: unknown, max = 128): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= max && value.trim() === value;
}

function validRequest(input: AdmissionSagaRequest): boolean {
  const ids = [
    input.requestId, input.workerId, input.assignmentId, input.subscriptionId,
    input.connectionId, input.quotaSessionId, input.sourceInstanceId,
    input.measurementEpoch, input.grantId
  ];
  return ids.every((id, index) => validId(id, index === 0 ? 96 : 128)) &&
    Number.isSafeInteger(input.requestedBytes) && input.requestedBytes > 0 &&
    Number.isSafeInteger(input.nowMs) && input.nowMs >= 0 &&
    Number.isSafeInteger(input.pendingExpiresAtMs) && input.pendingExpiresAtMs > input.nowMs &&
    Number.isSafeInteger(input.fencingToken) && input.fencingToken > 0 &&
    Number.isSafeInteger(input.grantIssuedAtMs) && input.grantIssuedAtMs === input.nowMs &&
    Number.isSafeInteger(input.grantExpiresAtMs) && input.grantExpiresAtMs > input.grantIssuedAtMs &&
    Number.isSafeInteger(input.grantReportingCutoffAtMs) &&
    input.grantReportingCutoffAtMs === input.grantExpiresAtMs + 600_000 &&
    Number.isSafeInteger(input.leaseExpiresAtMs) && input.leaseExpiresAtMs > input.nowMs &&
    input.grantExpiresAtMs <= input.leaseExpiresAtMs;
}

async function payloadHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function commandId(requestId: string, action: string): string {
  return `${requestId}:${action}`;
}

function quotaMatches(
  state: QuotaLedgerState | null,
  input: AdmissionSagaRequest
): QuotaAdmission | null {
  if (!state || state.status !== "active" || state.subscriptionId !== input.subscriptionId) return null;
  const session = state.sessions[input.quotaSessionId];
  const grant = state.grants[input.grantId];
  if (!session || !grant ||
      session.assignmentId !== input.assignmentId ||
      session.workerId !== input.workerId ||
      session.sourceInstanceId !== input.sourceInstanceId ||
      session.measurementEpoch !== input.measurementEpoch ||
      session.status !== "active" ||
      grant.sessionId !== input.quotaSessionId ||
      grant.sequence !== 1 ||
      grant.requestedBytes !== input.requestedBytes ||
      grant.issuedAtMs !== input.grantIssuedAtMs ||
      grant.expiresAtMs !== input.grantExpiresAtMs ||
      grant.reportingCutoffAtMs !== input.grantReportingCutoffAtMs ||
      grant.status !== "open") return null;
  return { session, grant };
}

function quotaCompensationMatches(
  state: QuotaLedgerState | null,
  input: AdmissionSagaRequest
): boolean {
  if (!state || state.subscriptionId !== input.subscriptionId) return false;
  const session = state.sessions[input.quotaSessionId];
  const grant = state.grants[input.grantId];
  return !!session && !!grant &&
    session.assignmentId === input.assignmentId &&
    session.workerId === input.workerId &&
    session.sourceInstanceId === input.sourceInstanceId &&
    session.measurementEpoch === input.measurementEpoch &&
    session.status === "uncertain" &&
    grant.sessionId === input.quotaSessionId &&
    grant.sequence === 1 &&
    grant.requestedBytes === input.requestedBytes &&
    grant.issuedAtMs === input.grantIssuedAtMs &&
    grant.expiresAtMs === input.grantExpiresAtMs &&
    grant.reportingCutoffAtMs === input.grantReportingCutoffAtMs &&
    grant.status === "uncertain" &&
    grant.reportId === null &&
    grant.reportedBytes === null;
}

async function abortPending(
  coordinator: ConnectionAdmissionCoordinator,
  input: AdmissionSagaRequest,
  code: string
): Promise<AdmissionSagaResult> {
  let current: ConnectionRecord | null;
  try {
    current = await coordinator.getConnection(input.connectionId);
  } catch {
    return { status: "uncertain", stage: "pre_abort_read", code: "coordinator_state_unknown" };
  }
  if (!current || current.state !== "pending" ||
      current.fencingToken !== input.fencingToken ||
      current.workerId !== input.workerId ||
      current.assignmentId !== input.assignmentId ||
      current.subscriptionId !== input.subscriptionId ||
      current.quotaSessionId !== input.quotaSessionId ||
      current.sourceInstanceId !== input.sourceInstanceId ||
      current.measurementEpoch !== input.measurementEpoch) {
    return { status: "uncertain", stage: "pre_abort_guard", code: "pending_state_not_proven" };
  }
  try {
    const result = await coordinator.abortPending({
      connectionId: input.connectionId,
      commandId: commandId(input.requestId, "abort"),
      payloadHash: await payloadHash({ action: "abort", request: input }),
      fencingToken: input.fencingToken,
      abortEvidenceId: commandId(input.requestId, "pre-relay-abort"),
      abortedAtMs: input.nowMs,
      relayHandoff: "not_started"
    });
    if (result.ok && result.value.state === "aborted") {
      return { status: "aborted", code, connection: result.value };
    }
    return { status: "uncertain", stage: "pending_abort", code: result.ok ? "abort_not_terminal" : result.code };
  } catch {
    return { status: "uncertain", stage: "pending_abort", code: "abort_response_unknown" };
  }
}

/**
 * Coordinates Coordinator -> Quota Ledger -> Coordinator activation.
 * This function never starts Relay or forwards payload. Callers must reuse the
 * exact request on retries; all command IDs and payload hashes are deterministic.
 */
export async function admitConnection(
  coordinator: ConnectionAdmissionCoordinator,
  quotaLedger: ConnectionAdmissionQuotaLedger,
  input: AdmissionSagaRequest
): Promise<AdmissionSagaResult> {
  if (!validRequest(input)) return { status: "rejected", code: "invalid_admission_request" };

  let reserve: CoordinatorResult;
  try {
    reserve = await coordinator.reserve({
      connectionId: input.connectionId,
      assignmentId: input.assignmentId,
      subscriptionId: input.subscriptionId,
      quotaSessionId: input.quotaSessionId,
      sourceInstanceId: input.sourceInstanceId,
      measurementEpoch: input.measurementEpoch,
      commandId: commandId(input.requestId, "reserve"),
      payloadHash: await payloadHash({ action: "reserve", request: input }),
      nowMs: input.nowMs,
      pendingExpiresAtMs: input.pendingExpiresAtMs,
      fencingToken: input.fencingToken
    });
  } catch {
    return { status: "uncertain", stage: "coordinator_reserve", code: "reserve_response_unknown" };
  }
  if (!reserve.ok) return { status: "rejected", code: reserve.code };

  let current: ConnectionRecord | null;
  try {
    current = await coordinator.getConnection(input.connectionId);
  } catch {
    return { status: "uncertain", stage: "coordinator_read", code: "coordinator_state_unknown" };
  }
  if (!current || current.workerId !== input.workerId ||
      current.assignmentId !== input.assignmentId ||
      current.subscriptionId !== input.subscriptionId ||
      current.quotaSessionId !== input.quotaSessionId ||
      current.sourceInstanceId !== input.sourceInstanceId ||
      current.measurementEpoch !== input.measurementEpoch ||
      current.fencingToken !== input.fencingToken) {
    return { status: "uncertain", stage: "coordinator_identity", code: "coordinator_identity_mismatch" };
  }
  if (current.state === "aborted") return { status: "aborted", code: "already_aborted", connection: current };
  if (current.state !== "pending" && current.state !== "active") {
    return { status: "uncertain", stage: "coordinator_state", code: `connection_${current.state}` };
  }

  let quotaState: QuotaLedgerState | null;
  try {
    quotaState = await quotaLedger.getState();
  } catch {
    return { status: "uncertain", stage: "quota_read_before_admit", code: "quota_state_unknown" };
  }
  const existingAdmission = quotaMatches(quotaState, input);
  const existingCompensation = quotaCompensationMatches(quotaState, input);

  if (current.state === "active") {
    return existingAdmission
      ? { status: "admitted", connection: current, quota: existingAdmission, replayed: true }
      : { status: "uncertain", stage: "active_without_matching_quota", code: "active_quota_mismatch" };
  }

  if (existingCompensation) {
    return abortPending(coordinator, input, "quota_compensation_replayed");
  }

  if (quotaState?.sessions[input.quotaSessionId] || quotaState?.grants[input.grantId]) {
    if (!existingAdmission) {
      return { status: "uncertain", stage: "quota_identity", code: "existing_quota_identity_conflict" };
    }
  }

  let admission: QuotaResult<QuotaAdmission>;
  try {
    admission = await quotaLedger.admitSession({
      sessionId: input.quotaSessionId,
      assignmentId: input.assignmentId,
      workerId: input.workerId,
      sourceInstanceId: input.sourceInstanceId,
      measurementEpoch: input.measurementEpoch,
      grantId: input.grantId,
      requestedBytes: input.requestedBytes,
      nowMs: input.nowMs,
      issuedAtMs: input.grantIssuedAtMs,
      expiresAtMs: input.grantExpiresAtMs,
      reportingCutoffAtMs: input.grantReportingCutoffAtMs
    });
  } catch {
    try {
      quotaState = await quotaLedger.getState();
    } catch {
      return { status: "uncertain", stage: "quota_admit", code: "quota_admission_response_unknown" };
    }
    admission = quotaMatches(quotaState, input)
      ? { ok: true, state: quotaState as QuotaLedgerState, value: quotaMatches(quotaState, input) as QuotaAdmission }
      : { ok: false, state: quotaState as QuotaLedgerState, code: "quota_admission_not_observed" };
  }

  if (!admission.ok) {
    let latest: QuotaLedgerState | null;
    try {
      latest = await quotaLedger.getState();
    } catch {
      return { status: "uncertain", stage: "quota_rejection_read", code: "quota_state_unknown" };
    }
    if (latest?.sessions[input.quotaSessionId] || latest?.grants[input.grantId]) {
      return { status: "uncertain", stage: "quota_rejection", code: "quota_state_conflicts_with_rejection" };
    }
    return abortPending(coordinator, input, admission.code);
  }

  const matched = quotaMatches(admission.state, input);
  if (!matched) {
    return { status: "uncertain", stage: "quota_admitted_identity", code: "quota_admission_identity_mismatch" };
  }

  let activation: CoordinatorResult;
  try {
    activation = await coordinator.activate({
      connectionId: input.connectionId,
      commandId: commandId(input.requestId, "activate"),
      payloadHash: await payloadHash({ action: "activate", request: input }),
      fencingToken: input.fencingToken,
      nowMs: input.nowMs,
      leaseExpiresAtMs: input.leaseExpiresAtMs
    });
  } catch {
    return { status: "uncertain", stage: "coordinator_activate", code: "activation_response_unknown" };
  }

  if (activation.ok && activation.value.state === "active") {
    return { status: "admitted", connection: activation.value, quota: matched, replayed: activation.replayed };
  }

  let afterActivation: ConnectionRecord | null;
  try {
    afterActivation = await coordinator.getConnection(input.connectionId);
  } catch {
    return { status: "uncertain", stage: "activation_reconcile", code: "coordinator_state_unknown" };
  }
  if (!afterActivation || afterActivation.state !== "pending") {
    return { status: "uncertain", stage: "activation_reconcile", code: "activation_not_safely_compensable" };
  }

  let closed: QuotaResult<QuotaSession>;
  try {
    closed = await quotaLedger.closeSession(input.quotaSessionId);
  } catch {
    return { status: "uncertain", stage: "quota_compensation", code: "quota_close_response_unknown" };
  }
  if (!closed.ok) {
    return { status: "uncertain", stage: "quota_compensation", code: closed.code };
  }
  if (closed.value.status !== "uncertain" && closed.value.status !== "closed") {
    return { status: "uncertain", stage: "quota_compensation", code: "quota_session_not_safely_closed" };
  }
  return abortPending(coordinator, input, activation.ok ? "activation_not_terminal" : activation.code);
}
