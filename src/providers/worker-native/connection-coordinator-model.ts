/**
 * Pure Connection Coordinator lifecycle model.
 *
 * This module is deliberately independent of Cloudflare bindings and storage.
 * It defines deterministic transition policy only; Durable Object serialization,
 * persistence, identity derivation and command-retention policy belong to later
 * implementation stages.
 */

export type ConnectionState =
  | "pending"
  | "active"
  | "closing"
  | "uncertain"
  | "revoked"
  | "closed"
  | "aborted";

export type ConnectionRecord = {
  connectionId: string;
  workerId: string;
  assignmentId: string;
  subscriptionId: string;
  quotaSessionId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
  state: ConnectionState;
  createdAtMs: number;
  pendingExpiresAtMs: number;
  leaseExpiresAtMs: number | null;
  lastRenewedAtMs: number | null;
  fencingToken: number;
  closeEvidenceId: string | null;
  closedAtMs: number | null;
  abortEvidenceId: string | null;
  abortedAtMs: number | null;
};

export type ConnectionCommandType =
  | "reserve"
  | "activate"
  | "renew"
  | "begin_close"
  | "confirm_close"
  | "revoke"
  | "mark_uncertain"
  | "abort_pending";

export type ConnectionCommandReceipt = {
  commandId: string;
  commandType: ConnectionCommandType;
  payloadHash: string;
  connectionId: string;
  result: "applied";
  record: ConnectionRecord;
};

export type ConnectionCoordinatorState = {
  workerId: string;
  connections: Record<string, ConnectionRecord>;
  commands: Record<string, ConnectionCommandReceipt>;
};

export type ConnectionResult<T> =
  | { ok: true; state: ConnectionCoordinatorState; value: T; replayed: boolean }
  | { ok: false; state: ConnectionCoordinatorState; code: string };

export type ConnectionCommandIdentity = {
  commandId: string;
  payloadHash: string;
};

export type ConnectionIdentity = {
  connectionId: string;
  workerId: string;
  assignmentId: string;
  subscriptionId: string;
  quotaSessionId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
};

const MAX_ID_LENGTH = 128;

function validId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH &&
    value.trim() === value;
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validFence(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function copyRecord(record: ConnectionRecord): ConnectionRecord {
  return { ...record };
}

function copyState(state: ConnectionCoordinatorState): ConnectionCoordinatorState {
  return {
    workerId: state.workerId,
    connections: Object.fromEntries(
      Object.entries(state.connections).map(([id, record]) => [id, copyRecord(record)])
    ),
    commands: Object.fromEntries(
      Object.entries(state.commands).map(([id, receipt]) => [
        id,
        { ...receipt, record: copyRecord(receipt.record) }
      ])
    )
  };
}

function validCommandIdentity(input: ConnectionCommandIdentity): boolean {
  return !!input && validId(input.commandId) && validId(input.payloadHash);
}

export function createConnectionCoordinator(workerId: string): ConnectionCoordinatorState {
  if (!validId(workerId)) throw new Error("invalid_worker_id");
  return { workerId, connections: {}, commands: {} };
}

/** A slot is retained until an explicit, valid Relay-close confirmation. */
export function connectionOccupiesSlot(record: ConnectionRecord): boolean {
  return record.state !== "closed" && record.state !== "aborted";
}

export function occupiedConnectionCount(state: ConnectionCoordinatorState): number {
  return Object.values(state.connections).filter(connectionOccupiesSlot).length;
}

export function connectionCoordinatorInvariantHolds(
  state: ConnectionCoordinatorState
): boolean {
  if (!validId(state.workerId)) return false;
  for (const [key, record] of Object.entries(state.connections)) {
    if (key !== record.connectionId ||
        !validId(record.connectionId) ||
        record.workerId !== state.workerId ||
        !validId(record.assignmentId) ||
        !validId(record.subscriptionId) ||
        !validId(record.quotaSessionId) ||
        !validId(record.sourceInstanceId) ||
        !validId(record.measurementEpoch) ||
        !validTimestamp(record.createdAtMs) ||
        !validTimestamp(record.pendingExpiresAtMs) ||
        record.pendingExpiresAtMs <= record.createdAtMs ||
        !validFence(record.fencingToken)) return false;

    if (record.state === "pending") {
      if (record.leaseExpiresAtMs !== null ||
          record.lastRenewedAtMs !== null ||
          record.closeEvidenceId !== null ||
          record.closedAtMs !== null ||
          record.abortEvidenceId !== null ||
          record.abortedAtMs !== null) return false;
    } else if (record.state === "active" || record.state === "closing" ||
               record.state === "uncertain" || record.state === "revoked") {
      if (!validTimestamp(record.leaseExpiresAtMs ?? -1) ||
          !validTimestamp(record.lastRenewedAtMs ?? -1) ||
          (record.lastRenewedAtMs as number) < record.createdAtMs ||
          (record.leaseExpiresAtMs as number) <= (record.lastRenewedAtMs as number) ||
          record.closeEvidenceId !== null ||
          record.closedAtMs !== null ||
          record.abortEvidenceId !== null ||
          record.abortedAtMs !== null) return false;
    } else if (record.state === "closed") {
      if (!validId(record.closeEvidenceId) ||
          !validTimestamp(record.closedAtMs ?? -1) ||
          record.leaseExpiresAtMs === null ||
          record.lastRenewedAtMs === null ||
          record.abortEvidenceId !== null ||
          record.abortedAtMs !== null ||
          (record.closedAtMs as number) < record.createdAtMs) return false;
    } else if (record.state === "aborted") {
      if (!validId(record.abortEvidenceId) ||
          !validTimestamp(record.abortedAtMs ?? -1) ||
          record.leaseExpiresAtMs !== null ||
          record.lastRenewedAtMs !== null ||
          record.closeEvidenceId !== null ||
          record.closedAtMs !== null ||
          (record.abortedAtMs as number) < record.createdAtMs) return false;
    } else {
      return false;
    }
  }

  for (const [key, receipt] of Object.entries(state.commands)) {
    if (key !== receipt.commandId ||
        !validId(receipt.commandId) ||
        !validId(receipt.payloadHash) ||
        !validId(receipt.connectionId) ||
        receipt.result !== "applied" ||
        !state.connections[receipt.connectionId] &&
          !validId(receipt.record.connectionId)) return false;
  }
  return true;
}

function resolveCommand<T>(
  state: ConnectionCoordinatorState,
  command: ConnectionCommandIdentity,
  commandType: ConnectionCommandType
): ConnectionResult<T> | null {
  if (!validCommandIdentity(command)) {
    return { ok: false, state, code: "invalid_command_identity" };
  }
  const prior = state.commands[command.commandId];
  if (!prior) return null;
  if (prior.commandType !== commandType || prior.payloadHash !== command.payloadHash) {
    return { ok: false, state, code: "command_id_conflict" };
  }
  return {
    ok: true,
    state,
    value: copyRecord(prior.record) as T,
    replayed: true
  };
}

function commitCommand<T>(
  state: ConnectionCoordinatorState,
  command: ConnectionCommandIdentity,
  commandType: ConnectionCommandType,
  record: ConnectionRecord
): ConnectionResult<T> {
  const next = copyState(state);
  const snapshot = copyRecord(record);
  next.connections[record.connectionId] = snapshot;
  next.commands[command.commandId] = {
    commandId: command.commandId,
    commandType,
    payloadHash: command.payloadHash,
    connectionId: record.connectionId,
    result: "applied",
    record: copyRecord(snapshot)
  };
  return {
    ok: true,
    state: next,
    value: copyRecord(snapshot) as T,
    replayed: false
  };
}

function findCurrentRecord(
  state: ConnectionCoordinatorState,
  connectionId: string
): ConnectionRecord | null {
  return state.connections[connectionId] ?? null;
}

function sameIdentity(record: ConnectionRecord, identity: ConnectionIdentity): boolean {
  return record.connectionId === identity.connectionId &&
    record.workerId === identity.workerId &&
    record.assignmentId === identity.assignmentId &&
    record.subscriptionId === identity.subscriptionId &&
    record.quotaSessionId === identity.quotaSessionId &&
    record.sourceInstanceId === identity.sourceInstanceId &&
    record.measurementEpoch === identity.measurementEpoch;
}

export function reserveConnection(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & ConnectionIdentity & {
    nowMs: number;
    pendingExpiresAtMs: number;
    fencingToken: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "reserve");
  if (replay) return replay;
  if (!input || !validId(input.connectionId) || !validId(input.workerId) ||
      !validId(input.assignmentId) || !validId(input.subscriptionId) ||
      !validId(input.quotaSessionId) || !validId(input.sourceInstanceId) ||
      !validId(input.measurementEpoch) || input.workerId !== state.workerId ||
      !validTimestamp(input.nowMs) || !validTimestamp(input.pendingExpiresAtMs) ||
      input.pendingExpiresAtMs <= input.nowMs || !validFence(input.fencingToken)) {
    return { ok: false, state, code: "invalid_reservation" };
  }

  const existing = findCurrentRecord(state, input.connectionId);
  if (existing) {
    return {
      ok: false,
      state,
      code: sameIdentity(existing, input) ? "connection_id_already_used" : "connection_id_conflict"
    };
  }

  const record: ConnectionRecord = {
    connectionId: input.connectionId,
    workerId: input.workerId,
    assignmentId: input.assignmentId,
    subscriptionId: input.subscriptionId,
    quotaSessionId: input.quotaSessionId,
    sourceInstanceId: input.sourceInstanceId,
    measurementEpoch: input.measurementEpoch,
    state: "pending",
    createdAtMs: input.nowMs,
    pendingExpiresAtMs: input.pendingExpiresAtMs,
    leaseExpiresAtMs: null,
    lastRenewedAtMs: null,
    fencingToken: input.fencingToken,
    closeEvidenceId: null,
    closedAtMs: null,
    abortEvidenceId: null,
    abortedAtMs: null
  };
  return commitCommand(state, input, "reserve", record);
}

/**
 * Compensates a reservation only while it is pending and before Relay handoff.
 * relayHandoff is an internal orchestration assertion, not cryptographic proof;
 * this command must remain behind a trusted, non-public coordinator boundary.
 */
export function abortPendingConnection(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    fencingToken: number;
    abortEvidenceId: string;
    abortedAtMs: number;
    relayHandoff: "not_started";
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "abort_pending");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validFence(input.fencingToken) ||
      !validId(input.abortEvidenceId) ||
      !validTimestamp(input.abortedAtMs) ||
      input.relayHandoff !== "not_started") {
    return { ok: false, state, code: "invalid_abort_evidence" };
  }
  if (record.state !== "pending") {
    return { ok: false, state, code: "only_pending_connection_can_be_aborted" };
  }
  if (record.fencingToken !== input.fencingToken) {
    return { ok: false, state, code: "stale_fencing_token" };
  }
  if (input.abortedAtMs < record.createdAtMs) {
    return { ok: false, state, code: "invalid_abort_timestamp" };
  }
  if (Object.values(state.connections).some(connection =>
    connection.abortEvidenceId === input.abortEvidenceId
  )) {
    return { ok: false, state, code: "abort_evidence_already_used" };
  }
  return commitCommand(state, input, "abort_pending", {
    ...record,
    state: "aborted",
    abortEvidenceId: input.abortEvidenceId,
    abortedAtMs: input.abortedAtMs
  });
}

export function activateConnection(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    fencingToken: number;
    nowMs: number;
    leaseExpiresAtMs: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "activate");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validTimestamp(input.nowMs) || !validTimestamp(input.leaseExpiresAtMs) ||
      input.leaseExpiresAtMs <= input.nowMs || !validFence(input.fencingToken)) {
    return { ok: false, state, code: "invalid_activation" };
  }
  if (record.state !== "pending") return { ok: false, state, code: "connection_not_pending" };
  if (input.nowMs >= record.pendingExpiresAtMs) {
    return { ok: false, state, code: "pending_reservation_expired" };
  }
  if (input.fencingToken !== record.fencingToken) {
    return { ok: false, state, code: "stale_fencing_token" };
  }
  return commitCommand(state, input, "activate", {
    ...record,
    state: "active",
    leaseExpiresAtMs: input.leaseExpiresAtMs,
    lastRenewedAtMs: input.nowMs
  });
}

export function renewConnection(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    sourceInstanceId: string;
    measurementEpoch: string;
    fencingToken: number;
    nowMs: number;
    leaseExpiresAtMs: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "renew");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validId(input.sourceInstanceId) || !validId(input.measurementEpoch) ||
      !validTimestamp(input.nowMs) || !validTimestamp(input.leaseExpiresAtMs) ||
      input.leaseExpiresAtMs <= input.nowMs || !validFence(input.fencingToken)) {
    return { ok: false, state, code: "invalid_renewal" };
  }
  if (record.state !== "active") return { ok: false, state, code: "connection_not_active" };
  if (input.sourceInstanceId !== record.sourceInstanceId ||
      input.measurementEpoch !== record.measurementEpoch ||
      input.fencingToken !== record.fencingToken) {
    return { ok: false, state, code: "stale_connection_owner" };
  }
  if (record.leaseExpiresAtMs === null || input.nowMs >= record.leaseExpiresAtMs) {
    return { ok: false, state, code: "connection_lease_expired" };
  }
  if (input.leaseExpiresAtMs <= record.leaseExpiresAtMs) {
    return { ok: false, state, code: "lease_must_advance" };
  }
  return commitCommand(state, input, "renew", {
    ...record,
    leaseExpiresAtMs: input.leaseExpiresAtMs,
    lastRenewedAtMs: input.nowMs
  });
}

export function beginConnectionClose(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    fencingToken: number;
    nowMs: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "begin_close");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validTimestamp(input.nowMs) || !validFence(input.fencingToken)) {
    return { ok: false, state, code: "invalid_close_request" };
  }
  if (record.state === "closed") return { ok: false, state, code: "connection_already_closed" };
  if (record.state === "pending") return { ok: false, state, code: "connection_not_active" };
  if (record.fencingToken !== input.fencingToken) {
    return { ok: false, state, code: "stale_fencing_token" };
  }
  if (record.state === "revoked") return { ok: false, state, code: "connection_revoked" };
  if (record.state === "closing") return { ok: false, state, code: "connection_already_closing" };
  return commitCommand(state, input, "begin_close", { ...record, state: "closing" });
}

export function confirmConnectionClose(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    fencingToken: number;
    closeEvidenceId: string;
    closedAtMs: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "confirm_close");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validFence(input.fencingToken) || !validId(input.closeEvidenceId) ||
      !validTimestamp(input.closedAtMs)) {
    return { ok: false, state, code: "invalid_close_evidence" };
  }
  if (record.state === "closed") {
    return record.closeEvidenceId === input.closeEvidenceId &&
      record.fencingToken === input.fencingToken
      ? { ok: true, state, value: record, replayed: true }
      : { ok: false, state, code: "connection_already_closed" };
  }
  if (record.fencingToken !== input.fencingToken) {
    return { ok: false, state, code: "stale_fencing_token" };
  }
  if (record.state === "pending") {
    return { ok: false, state, code: "pending_connection_has_no_relay_close" };
  }
  if (input.closedAtMs < record.createdAtMs) {
    return { ok: false, state, code: "invalid_close_timestamp" };
  }
  return commitCommand(state, input, "confirm_close", {
    ...record,
    state: "closed",
    closeEvidenceId: input.closeEvidenceId,
    closedAtMs: input.closedAtMs
  });
}

export function revokeConnection(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    fencingToken: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "revoke");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validFence(input.fencingToken)) return { ok: false, state, code: "invalid_fencing_token" };
  if (record.state === "closed") return { ok: false, state, code: "connection_already_closed" };
  if (record.fencingToken !== input.fencingToken) {
    return { ok: false, state, code: "stale_fencing_token" };
  }
  if (record.state === "pending") return { ok: false, state, code: "pending_connection_cannot_be_revoked" };
  return commitCommand(state, input, "revoke", { ...record, state: "revoked" });
}

export function markConnectionUncertain(
  state: ConnectionCoordinatorState,
  input: ConnectionCommandIdentity & {
    connectionId: string;
    fencingToken: number;
    nowMs: number;
  }
): ConnectionResult<ConnectionRecord> {
  const replay = resolveCommand<ConnectionRecord>(state, input, "mark_uncertain");
  if (replay) return replay;
  const record = findCurrentRecord(state, input.connectionId);
  if (!record) return { ok: false, state, code: "connection_not_found" };
  if (!validFence(input.fencingToken) || !validTimestamp(input.nowMs)) {
    return { ok: false, state, code: "invalid_uncertain_transition" };
  }
  if (record.state !== "active" && record.state !== "closing") {
    return { ok: false, state, code: "connection_not_eligible_for_uncertain" };
  }
  if (record.fencingToken !== input.fencingToken) {
    return { ok: false, state, code: "stale_fencing_token" };
  }
  if (record.leaseExpiresAtMs === null || input.nowMs < record.leaseExpiresAtMs) {
    return { ok: false, state, code: "connection_lease_not_expired" };
  }
  return commitCommand(state, input, "mark_uncertain", { ...record, state: "uncertain" });
}
