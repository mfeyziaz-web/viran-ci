import type { ConnectionRecord } from "./connection-coordinator-model";
import type { QuotaLedgerState, QuotaResult, ByteGrant } from "./quota-ledger-model";
import type { PreparedRelayTerminalResult, RelayWebSocketCloseEvidence } from "./prepared-websocket-tcp-bridge";

export interface RelayTerminalCoordinator {
  getConnection(connectionId: string): Promise<ConnectionRecord | null>;
  beginClose(input: {
    connectionId: string;
    commandId: string;
    payloadHash: string;
    fencingToken: number;
    nowMs: number;
  }): Promise<{ ok: true; value: ConnectionRecord; replayed: boolean } | { ok: false; code: string }>;
  confirmClose(input: {
    connectionId: string;
    commandId: string;
    payloadHash: string;
    fencingToken: number;
    closeEvidenceId: string;
    closedAtMs: number;
  }): Promise<{ ok: true; value: ConnectionRecord; replayed: boolean } | { ok: false; code: string }>;
}

export interface RelayTerminalQuotaLedger {
  getState(): Promise<QuotaLedgerState | null>;
  settleGrant(input: {
    grantId: string;
    reportId: string;
    bytesUp: number;
    bytesDown: number;
    observedAtMs: number;
  }): Promise<QuotaResult<ByteGrant>>;
  markGrantUncertain(grantId: string): Promise<QuotaResult<ByteGrant>>;
}

export type RelayTerminalIdentity = {
  connectionId: string;
  workerId: string;
  assignmentId: string;
  subscriptionId: string;
  quotaSessionId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
  fencingToken: number;
  grantId: string;
};

export type RelayTerminalResult =
  | { status: "closed"; connection: ConnectionRecord; grantId: string; reportId: string; bytesUp: number; bytesDown: number; replayed: boolean }
  | { status: "uncertain"; stage: string; code: string }
  | { status: "rejected"; stage: string; code: string };

function sameConnection(record: ConnectionRecord | null, identity: RelayTerminalIdentity): record is ConnectionRecord {
  return !!record &&
    record.connectionId === identity.connectionId &&
    record.workerId === identity.workerId &&
    record.assignmentId === identity.assignmentId &&
    record.subscriptionId === identity.subscriptionId &&
    record.quotaSessionId === identity.quotaSessionId &&
    record.sourceInstanceId === identity.sourceInstanceId &&
    record.measurementEpoch === identity.measurementEpoch &&
    record.fencingToken === identity.fencingToken;
}

function cleanCloseEvidence(
  terminal: PreparedRelayTerminalResult,
  identity: RelayTerminalIdentity
): RelayWebSocketCloseEvidence | null {
  const evidence = terminal.closeEvidence;
  if (!terminal.started || terminal.uncertain ||
      terminal.reason !== "websocket_clean_peer_close" ||
      !evidence ||
      evidence.connectionId !== identity.connectionId ||
      evidence.fencingToken !== identity.fencingToken ||
      evidence.classification !== "clean_peer_close" ||
      evidence.code !== 1000 ||
      evidence.wasClean !== true ||
      !Number.isSafeInteger(evidence.observedAtMs) ||
      evidence.observedAtMs < 0 ||
      !Number.isSafeInteger(terminal.bytesUp) || terminal.bytesUp < 0 ||
      !Number.isSafeInteger(terminal.bytesDown) || terminal.bytesDown < 0 ||
      !Number.isSafeInteger(terminal.totalBytes) ||
      terminal.totalBytes !== terminal.bytesUp + terminal.bytesDown) return null;
  return evidence;
}

async function stableId(prefix: string, value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}:${hex}`;
}

function settledReportMatches(
  state: QuotaLedgerState | null,
  identity: RelayTerminalIdentity,
  id: string,
  terminal: PreparedRelayTerminalResult,
  observedAtMs: number
): boolean {
  const grant = state?.grants[identity.grantId];
  const report = state?.reports[id];
  return !!state &&
    state.subscriptionId === identity.subscriptionId &&
    grant?.status === "settled" &&
    grant.sessionId === identity.quotaSessionId &&
    grant.reportId === id &&
    grant.bytesUp === terminal.bytesUp &&
    grant.bytesDown === terminal.bytesDown &&
    report?.grantId === identity.grantId &&
    report.reportedBytes === terminal.totalBytes &&
    report.bytesUp === terminal.bytesUp &&
    report.bytesDown === terminal.bytesDown &&
    report.observedAtMs === observedAtMs;
}

async function preserveUncertainty(
  quota: RelayTerminalQuotaLedger,
  grantId: string,
  stage: string,
  code: string
): Promise<RelayTerminalResult> {
  try {
    await quota.markGrantUncertain(grantId);
  } catch {
    // A failed uncertainty write does not prove that the grant was released.
    // Keep the Coordinator occupied and surface the original ambiguous result.
  }
  return { status: "uncertain", stage, code };
}

/**
 * Settles the exact terminal byte report before transitioning the Coordinator
 * through closing to closed. Any ambiguous or non-clean transport outcome
 * retains the Coordinator slot and does not refund reserved quota.
 */
export async function settleAndCloseRelay(
  coordinator: RelayTerminalCoordinator,
  quota: RelayTerminalQuotaLedger,
  identity: RelayTerminalIdentity,
  terminal: PreparedRelayTerminalResult,
  now: () => number = () => Date.now()
): Promise<RelayTerminalResult> {
  const evidence = cleanCloseEvidence(terminal, identity);
  if (!evidence || !terminal.grantId || terminal.grantId !== identity.grantId) {
    return preserveUncertainty(quota, identity.grantId, "transport_terminal", "clean_peer_close_evidence_required");
  }

  let connection: ConnectionRecord | null;
  try {
    connection = await coordinator.getConnection(identity.connectionId);
  } catch {
    return preserveUncertainty(quota, identity.grantId, "coordinator_readback", "connection_readback_unavailable");
  }
  if (!sameConnection(connection, identity)) {
    return preserveUncertainty(quota, identity.grantId, "coordinator_identity", "connection_identity_mismatch");
  }
  if (connection.state === "closed") {
    const id = closeEvidenceId(identity, evidence);
    return connection.closeEvidenceId === id && connection.closedAtMs === evidence.observedAtMs
      ? { status: "closed", connection, grantId: identity.grantId, reportId: reportId(identity), bytesUp: terminal.bytesUp, bytesDown: terminal.bytesDown, replayed: true }
      : { status: "rejected", stage: "coordinator_readback", code: "connection_closed_with_different_evidence" };
  }

  const id = await stableId("relay-report-v1", [
    identity.connectionId, identity.fencingToken, identity.grantId
  ]);
  const closeId = await stableId("relay-close-v1", [
    identity.connectionId, identity.fencingToken, evidence.code, evidence.observedAtMs
  ]);
  const commandBase = await stableId("relay-terminal-v1", [
    identity.connectionId, identity.fencingToken, identity.grantId
  ]);
  const observedAtMs = evidence.observedAtMs;
  const settledAtMs = now();
  if (!Number.isSafeInteger(settledAtMs) || settledAtMs < observedAtMs) {
    return preserveUncertainty(quota, identity.grantId, "settlement_clock", "invalid_settlement_clock");
  }

  let previouslySettled: boolean;
  try {
    previouslySettled = settledReportMatches(
      await quota.getState(), identity, id, terminal, observedAtMs
    );
  } catch {
    return preserveUncertainty(quota, identity.grantId, "quota_preflight_readback", "quota_readback_unavailable");
  }

  let settlement: QuotaResult<ByteGrant> | null = null;
  try {
    settlement = await quota.settleGrant({
      grantId: identity.grantId,
      reportId: id,
      bytesUp: terminal.bytesUp,
      bytesDown: terminal.bytesDown,
      observedAtMs
    });
  } catch {
    // Resolve a lost response by authoritative readback below.
  }

  let quotaState: QuotaLedgerState | null;
  try {
    quotaState = await quota.getState();
  } catch {
    return preserveUncertainty(quota, identity.grantId, "quota_readback", "settlement_result_unknown");
  }
  if (!settledReportMatches(quotaState, identity, id, terminal, observedAtMs)) {
    return preserveUncertainty(
      quota,
      identity.grantId,
      "quota_settlement",
      settlement && !settlement.ok ? settlement.code : "settlement_not_confirmed"
    );
  }

  if (connection.state !== "closing") {
    const at = now();
    if (!Number.isSafeInteger(at) || at < observedAtMs) {
      return { status: "uncertain", stage: "close_clock", code: "invalid_close_clock" };
    }
    let begun: Awaited<ReturnType<RelayTerminalCoordinator["beginClose"]>>;
    try {
      begun = await coordinator.beginClose({
        connectionId: identity.connectionId,
        commandId: `${commandBase}:begin`,
        payloadHash: await stableId("relay-command-payload-v1", ["begin_close", identity.connectionId, identity.fencingToken, closeId]),
        fencingToken: identity.fencingToken,
        nowMs: at
      });
    } catch {
      return { status: "uncertain", stage: "begin_close", code: "begin_close_result_unknown" };
    }
    if (!begun.ok) {
      return { status: "uncertain", stage: "begin_close", code: begun.code };
    }
  }

  try {
    connection = await coordinator.getConnection(identity.connectionId);
  } catch {
    return { status: "uncertain", stage: "closing_readback", code: "closing_readback_unavailable" };
  }
  if (!sameConnection(connection, identity) || connection.state !== "closing") {
    return { status: "uncertain", stage: "closing_readback", code: "connection_not_authoritatively_closing" };
  }

  let confirmed: Awaited<ReturnType<RelayTerminalCoordinator["confirmClose"]>>;
  try {
    confirmed = await coordinator.confirmClose({
      connectionId: identity.connectionId,
      commandId: `${commandBase}:confirm`,
      payloadHash: await stableId("relay-command-payload-v1", ["confirm_close", identity.connectionId, identity.fencingToken, closeId, observedAtMs]),
      fencingToken: identity.fencingToken,
      closeEvidenceId: closeId,
      closedAtMs: observedAtMs
    });
  } catch {
    return { status: "uncertain", stage: "confirm_close", code: "confirm_close_result_unknown" };
  }
  if (!confirmed.ok) {
    return { status: "uncertain", stage: "confirm_close", code: confirmed.code };
  }

  try {
    connection = await coordinator.getConnection(identity.connectionId);
  } catch {
    return { status: "uncertain", stage: "closed_readback", code: "closed_readback_unavailable" };
  }
  if (!sameConnection(connection, identity) ||
      connection.state !== "closed" ||
      connection.closeEvidenceId !== closeId ||
      connection.closedAtMs !== observedAtMs) {
    return { status: "uncertain", stage: "closed_readback", code: "closed_state_not_confirmed" };
  }

  return {
    status: "closed",
    connection,
    grantId: identity.grantId,
    reportId: id,
    bytesUp: terminal.bytesUp,
    bytesDown: terminal.bytesDown,
    replayed: previouslySettled
  };
}
