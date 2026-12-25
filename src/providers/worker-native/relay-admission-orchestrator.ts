import type { ConnectionRecord } from "./connection-coordinator-model";
import {
  admitConnection,
  type AdmissionSagaRequest,
  type ConnectionAdmissionCoordinator,
  type ConnectionAdmissionQuotaLedger
} from "./connection-admission-saga";
import type { QuotaLedgerState } from "./quota-ledger-model";
import type {
  PreparedWebSocketTcpBridge,
  VerifiedRelayByteGrant
} from "./prepared-websocket-tcp-bridge";

export type RelayAdmissionStartResult =
  | {
      status: "started";
      connection: ConnectionRecord;
      grantId: string;
      grantedBytes: number;
      expiresAtMs: number;
      replayed: boolean;
    }
  | { status: "rejected"; stage: string; code: string }
  | { status: "uncertain"; stage: string; code: string };

function coordinatorMatches(
  connection: ConnectionRecord | null,
  input: AdmissionSagaRequest,
  nowMs: number
): connection is ConnectionRecord {
  return !!connection &&
    connection.state === "active" &&
    connection.connectionId === input.connectionId &&
    connection.workerId === input.workerId &&
    connection.assignmentId === input.assignmentId &&
    connection.subscriptionId === input.subscriptionId &&
    connection.quotaSessionId === input.quotaSessionId &&
    connection.sourceInstanceId === input.sourceInstanceId &&
    connection.measurementEpoch === input.measurementEpoch &&
    connection.fencingToken === input.fencingToken &&
    connection.leaseExpiresAtMs !== null &&
    connection.leaseExpiresAtMs > nowMs;
}

function readBackGrant(
  state: QuotaLedgerState | null,
  input: AdmissionSagaRequest,
  nowMs: number
): QuotaLedgerState["grants"][string] | null {
  if (!state || state.status !== "active" ||
      state.subscriptionId !== input.subscriptionId ||
      state.expiresAtMs <= nowMs) return null;
  const session = state.sessions[input.quotaSessionId];
  const grant = state.grants[input.grantId];
  if (!session || !grant ||
      session.sessionId !== input.quotaSessionId ||
      session.assignmentId !== input.assignmentId ||
      session.workerId !== input.workerId ||
      session.sourceInstanceId !== input.sourceInstanceId ||
      session.measurementEpoch !== input.measurementEpoch ||
      session.status !== "active" ||
      session.lastSequence !== 1 ||
      grant.grantId !== input.grantId ||
      grant.sessionId !== input.quotaSessionId ||
      grant.sequence !== 1 ||
      grant.status !== "open" ||
      grant.requestedBytes !== input.requestedBytes ||
      !Number.isSafeInteger(grant.grantedBytes) ||
      grant.grantedBytes <= 0 ||
      grant.grantedBytes > grant.requestedBytes ||
      grant.issuedAtMs !== input.grantIssuedAtMs ||
      grant.expiresAtMs !== input.grantExpiresAtMs ||
      grant.reportingCutoffAtMs !== input.grantReportingCutoffAtMs ||
      grant.expiresAtMs === null ||
      grant.expiresAtMs <= nowMs) return null;
  return grant;
}

/**
 * The trusted D2-B start barrier.
 *
 * The caller supplies only the immutable admission request and a prepared
 * bridge. This function never accepts a caller-created VerifiedRelayByteGrant:
 * it constructs one only after the admission saga and authoritative
 * Coordinator + Quota Ledger readbacks agree on the complete identity.
 *
 * This service does not settle usage, close the Coordinator record, or release
 * capacity. Those terminal operations belong to the separate D2-C stage.
 */
export async function admitAndStartRelay(
  coordinator: ConnectionAdmissionCoordinator,
  quotaLedger: ConnectionAdmissionQuotaLedger,
  bridge: PreparedWebSocketTcpBridge,
  input: AdmissionSagaRequest,
  now: () => number = () => Date.now()
): Promise<RelayAdmissionStartResult> {
  const admission = await admitConnection(coordinator, quotaLedger, input);
  if (admission.status === "rejected" || admission.status === "aborted") {
    return { status: "rejected", stage: "admission", code: admission.code };
  }
  if (admission.status === "uncertain") {
    return { status: "uncertain", stage: admission.stage, code: admission.code };
  }

  let connection: ConnectionRecord | null;
  let quotaState: QuotaLedgerState | null;
  try {
    [connection, quotaState] = await Promise.all([
      coordinator.getConnection(input.connectionId),
      quotaLedger.getState()
    ]);
  } catch {
    return { status: "uncertain", stage: "authoritative_readback", code: "readback_unavailable" };
  }

  const nowMs = now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    return { status: "uncertain", stage: "clock", code: "invalid_start_clock" };
  }
  if (!coordinatorMatches(connection, input, nowMs)) {
    return { status: "uncertain", stage: "coordinator_readback", code: "active_connection_identity_mismatch" };
  }
  const grant = readBackGrant(quotaState, input, nowMs);
  if (!grant) {
    return { status: "uncertain", stage: "quota_readback", code: "active_session_or_open_grant_mismatch" };
  }
  if (grant.expiresAtMs === null || grant.expiresAtMs > connection.leaseExpiresAtMs!) {
    return { status: "uncertain", stage: "lease_binding", code: "grant_exceeds_connection_lease" };
  }

  const verifiedGrant: VerifiedRelayByteGrant = {
    sessionId: input.quotaSessionId,
    subscriptionId: input.subscriptionId,
    fencingToken: connection.fencingToken,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    sourceInstanceId: input.sourceInstanceId,
    measurementEpoch: input.measurementEpoch,
    connectionId: input.connectionId,
    grantId: grant.grantId,
    grantSequence: grant.sequence,
    limitBytes: grant.grantedBytes,
    expiresAtMs: grant.expiresAtMs
  };

  const started = bridge.start(verifiedGrant);
  if (!started.started) {
    // Coordinator is already active. Never compensate or release capacity based
    // solely on a local bridge-start rejection; reconcile as uncertain.
    return { status: "uncertain", stage: "relay_start", code: started.reason };
  }

  return {
    status: "started",
    connection,
    grantId: grant.grantId,
    grantedBytes: grant.grantedBytes,
    expiresAtMs: grant.expiresAtMs,
    replayed: admission.replayed
  };
}
