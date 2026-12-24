import type { ConnectionRecord } from "./connection-coordinator-model";
import type { ConnectionCoordinatorDO } from "./connection-coordinator-do";
import type { QuotaAdmission } from "./quota-ledger-model";
import type { QuotaLedgerDO } from "./quota-ledger-do";

type CoordinatorClient = Pick<ConnectionCoordinatorDO, "reserve" | "activate" | "abortPending">;
type QuotaClient = Pick<QuotaLedgerDO, "admitSession" | "closeSession">;

export type ConnectionAdmissionInput = {
  /** Stable caller-owned id for this logical admission; reuse unchanged on every retry. */
  admissionId: string;
  workerId: string;
  assignmentId: string;
  subscriptionId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
  fencingToken: number;
  /** All timestamps are immutable request data and must be reused on retries. */
  nowMs: number;
  pendingExpiresAtMs: number;
  firstGrantBytes: number;
  grantIssuedAtMs: number;
  grantExpiresAtMs: number;
  grantReportingCutoffAtMs: number;
  activeLeaseExpiresAtMs: number;
};

export type ConnectionAdmissionResult =
  | {
      status: "admitted";
      connection: ConnectionRecord;
      quota: QuotaAdmission;
      relayStarted: false;
    }
  | {
      status: "rejected";
      stage: "coordinator_reserve" | "quota_admission";
      code: string;
      reservationAborted: true;
      relayStarted: false;
    }
  | {
      status: "reconciliation_required";
      stage: "coordinator_reserve" | "quota_admission" | "coordinator_activate" |
        "quota_compensation" | "coordinator_abort";
      code: string;
      relayStarted: false;
    };

const MAX_ID_LENGTH = 128;

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= MAX_ID_LENGTH && value.trim() === value;
}

function validTime(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

async function payloadHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function validateInput(input: ConnectionAdmissionInput): string | null {
  if (!input || !validId(input.admissionId) || input.admissionId.length > 80 ||
      !validId(input.workerId) || !validId(input.assignmentId) ||
      !validId(input.subscriptionId) || !validId(input.sourceInstanceId) ||
      !validId(input.measurementEpoch) ||
      !Number.isSafeInteger(input.fencingToken) || input.fencingToken <= 0 ||
      !validTime(input.nowMs) || !validTime(input.pendingExpiresAtMs) ||
      input.pendingExpiresAtMs <= input.nowMs ||
      !Number.isSafeInteger(input.firstGrantBytes) || input.firstGrantBytes <= 0 ||
      !validTime(input.grantIssuedAtMs) || !validTime(input.grantExpiresAtMs) ||
      input.grantExpiresAtMs <= input.grantIssuedAtMs ||
      input.grantExpiresAtMs > input.grantReportingCutoffAtMs ||
      input.grantReportingCutoffAtMs !== input.grantExpiresAtMs + 600_000 ||
      input.nowMs < input.grantIssuedAtMs || input.activeLeaseExpiresAtMs <= input.nowMs ||
      !validTime(input.activeLeaseExpiresAtMs)) return "invalid_admission_input";
  return null;
}

/**
 * Coordinates a pre-Relay admission across the Worker-scoped Connection
 * Coordinator and subscription-scoped Quota Ledger. The two DOs do not share
 * a transaction: deterministic identities make retries recoverable.
 *
 * This function never starts Relay, performs a handoff, or forwards payload.
 * Callers must persist the complete input and reuse it unchanged on retries.
 */
export async function admitWorkerConnection(
  coordinator: CoordinatorClient,
  quotaLedger: QuotaClient,
  input: ConnectionAdmissionInput
): Promise<ConnectionAdmissionResult> {
  const invalid = validateInput(input);
  if (invalid) {
    return { status: "rejected", stage: "coordinator_reserve", code: invalid,
      reservationAborted: true, relayStarted: false };
  }

  const connectionId = `${input.admissionId}:connection`;
  const quotaSessionId = `${input.admissionId}:quota-session`;
  const grantId = `${input.admissionId}:first-grant`;
  const reserveCommandId = `${input.admissionId}:coordinator-reserve`;
  const quotaCommandId = `${input.admissionId}:quota-admit`;
  const activateCommandId = `${input.admissionId}:coordinator-activate`;
  const closeCommandId = `${input.admissionId}:quota-close`;
  const abortCommandId = `${input.admissionId}:coordinator-abort`;
  const abortEvidenceId = `${input.admissionId}:pre-relay-abort`;

  if ([connectionId, quotaSessionId, grantId, reserveCommandId, quotaCommandId,
    activateCommandId, closeCommandId, abortCommandId, abortEvidenceId].some(id => !validId(id))) {
    return { status: "rejected", stage: "coordinator_reserve", code: "derived_identity_too_long",
      reservationAborted: true, relayStarted: false };
  }

  const identity = {
    connectionId,
    assignmentId: input.assignmentId,
    subscriptionId: input.subscriptionId,
    quotaSessionId,
    sourceInstanceId: input.sourceInstanceId,
    measurementEpoch: input.measurementEpoch
  };

  const reservePayload = {
    operation: "reserve",
    ...identity,
    workerId: input.workerId,
    fencingToken: input.fencingToken,
    nowMs: input.nowMs,
    pendingExpiresAtMs: input.pendingExpiresAtMs
  };
  let reserved: Awaited<ReturnType<CoordinatorClient["reserve"]>>;
  try {
    reserved = await coordinator.reserve({
      ...identity,
      commandId: reserveCommandId,
      payloadHash: await payloadHash(reservePayload),
      fencingToken: input.fencingToken,
      nowMs: input.nowMs,
      pendingExpiresAtMs: input.pendingExpiresAtMs
    });
  } catch {
    return { status: "reconciliation_required", stage: "coordinator_reserve",
      code: "coordinator_reserve_response_unknown", relayStarted: false };
  }
  if (!reserved.ok) {
    return { status: "rejected", stage: "coordinator_reserve", code: reserved.code,
      reservationAborted: true, relayStarted: false };
  }

  const quotaPayload = {
    operation: "quota_admit",
    ...identity,
    grantId,
    requestedBytes: input.firstGrantBytes,
    nowMs: input.nowMs,
    issuedAtMs: input.grantIssuedAtMs,
    expiresAtMs: input.grantExpiresAtMs,
    reportingCutoffAtMs: input.grantReportingCutoffAtMs
  };
  let admitted: Awaited<ReturnType<QuotaClient["admitSession"]>>;
  try {
    admitted = await quotaLedger.admitSession({
      sessionId: quotaSessionId,
      assignmentId: input.assignmentId,
      workerId: input.workerId,
      sourceInstanceId: input.sourceInstanceId,
      measurementEpoch: input.measurementEpoch,
      grantId,
      requestedBytes: input.firstGrantBytes,
      nowMs: input.nowMs,
      issuedAtMs: input.grantIssuedAtMs,
      expiresAtMs: input.grantExpiresAtMs,
      reportingCutoffAtMs: input.grantReportingCutoffAtMs
    });
  } catch {
    // The Ledger may have committed before the response was lost. Never abort
    // or issue new identities here; retry the same admission to recover it.
    return { status: "reconciliation_required", stage: "quota_admission",
      code: "quota_admission_response_unknown", relayStarted: false };
  }
  if (!admitted.ok) {
    const aborted = await abortPreRelayReservation(
      coordinator, input, identity, abortCommandId, abortEvidenceId
    );
    if (!aborted.ok) {
      return { status: "reconciliation_required", stage: "coordinator_abort",
        code: aborted.code, relayStarted: false };
    }
    return { status: "rejected", stage: "quota_admission", code: admitted.code,
      reservationAborted: true, relayStarted: false };
  }

  let activated: Awaited<ReturnType<CoordinatorClient["activate"]>>;
  try {
    activated = await coordinator.activate({
      commandId: activateCommandId,
      payloadHash: await payloadHash({
        operation: "activate",
        connectionId,
        fencingToken: input.fencingToken,
        nowMs: input.nowMs,
        leaseExpiresAtMs: input.activeLeaseExpiresAtMs
      }),
      connectionId,
      fencingToken: input.fencingToken,
      nowMs: input.nowMs,
      leaseExpiresAtMs: input.activeLeaseExpiresAtMs
    });
  } catch {
    // Activation may have committed. Keep the reservation and quota intact;
    // a retry with the same activation command resolves the uncertain result.
    return { status: "reconciliation_required", stage: "coordinator_activate",
      code: "coordinator_activation_response_unknown", relayStarted: false };
  }

  if (!activated.ok) {
    let closed: Awaited<ReturnType<QuotaClient["closeSession"]>>;
    try {
      closed = await quotaLedger.closeSession(quotaSessionId);
    } catch {
      return { status: "reconciliation_required", stage: "quota_compensation",
        code: "quota_close_response_unknown", relayStarted: false };
    }
    if (!closed.ok) {
      return { status: "reconciliation_required", stage: "quota_compensation",
        code: closed.code, relayStarted: false };
    }
    const aborted = await abortPreRelayReservation(
      coordinator, input, identity, abortCommandId, abortEvidenceId
    );
    if (!aborted.ok) {
      return { status: "reconciliation_required", stage: "coordinator_abort",
        code: aborted.code, relayStarted: false };
    }
    return { status: "rejected", stage: "coordinator_reserve",
      code: activated.code, reservationAborted: true, relayStarted: false };
  }

  return {
    status: "admitted",
    connection: activated.value,
    quota: admitted.value,
    relayStarted: false
  };
}

async function abortPreRelayReservation(
  coordinator: CoordinatorClient,
  input: ConnectionAdmissionInput,
  identity: {
    connectionId: string;
    assignmentId: string;
    subscriptionId: string;
    quotaSessionId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
  },
  commandId: string,
  evidenceId: string
): Promise<{ ok: true } | { ok: false; code: string }> {
  try {
    const result = await coordinator.abortPending({
      commandId,
      payloadHash: await payloadHash({
        operation: "abort_pending",
        ...identity,
        fencingToken: input.fencingToken,
        abortEvidenceId: evidenceId,
        abortedAtMs: input.nowMs,
        relayHandoff: "not_started"
      }),
      connectionId: identity.connectionId,
      fencingToken: input.fencingToken,
      abortEvidenceId: evidenceId,
      abortedAtMs: input.nowMs,
      relayHandoff: "not_started"
    });
    return result.ok ? { ok: true } : { ok: false, code: result.code };
  } catch {
    return { ok: false, code: "coordinator_abort_response_unknown" };
  }
}
