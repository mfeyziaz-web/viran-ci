import { describe, expect, it } from "vitest";
import {
  abortPendingConnection,
  activateConnection,
  createConnectionCoordinator,
  reserveConnection,
  type ConnectionCoordinatorState,
  type ConnectionRecord
} from "../src/providers/worker-native/connection-coordinator-model";
import {
  admitQuotaSession,
  closeQuotaSession,
  createQuotaLedger,
  type QuotaLedgerState,
  type QuotaResult,
  type QuotaSession
} from "../src/providers/worker-native/quota-ledger-model";
import type {
  AdmissionSagaRequest,
  ConnectionAdmissionCoordinator,
  ConnectionAdmissionQuotaLedger
} from "../src/providers/worker-native/connection-admission-saga";
import {
  admitAndStartRelay
} from "../src/providers/worker-native/relay-admission-orchestrator";
import type {
  PreparedWebSocketTcpBridge,
  RelayStartResult,
  VerifiedRelayByteGrant
} from "../src/providers/worker-native/prepared-websocket-tcp-bridge";
import type { PreparedRelayTerminalResult } from "../src/providers/worker-native/prepared-websocket-tcp-bridge";

const NOW = 1_900_000_000_000;

function request(overrides: Partial<AdmissionSagaRequest> = {}): AdmissionSagaRequest {
  return {
    requestId: "orchestrator-request-0001",
    workerId: "worker-orchestrator-0001",
    assignmentId: "assignment-orchestrator-0001",
    subscriptionId: "subscription-orchestrator-0001",
    connectionId: "connection-orchestrator-0001",
    quotaSessionId: "quota-session-orchestrator-0001",
    sourceInstanceId: "source-instance-orchestrator-0001",
    measurementEpoch: "measurement-epoch-orchestrator-0001",
    grantId: "grant-orchestrator-0001",
    requestedBytes: 1024,
    nowMs: NOW,
    pendingExpiresAtMs: NOW + 10_000,
    fencingToken: 9,
    grantIssuedAtMs: NOW,
    grantExpiresAtMs: NOW + 20_000,
    grantReportingCutoffAtMs: NOW + 620_000,
    leaseExpiresAtMs: NOW + 30_000,
    ...overrides
  };
}

class MemoryCoordinator implements ConnectionAdmissionCoordinator {
  state: ConnectionCoordinatorState;
  readbackOverride: ((record: ConnectionRecord | null) => ConnectionRecord | null) | null = null;
  private readbackCalls = 0;

  constructor(workerId: string) {
    this.state = createConnectionCoordinator(workerId);
  }

  async reserve(input: Parameters<ConnectionAdmissionCoordinator["reserve"]>[0]) {
    const result = reserveConnection(this.state, { ...input, workerId: this.state.workerId });
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }

  async activate(input: Parameters<ConnectionAdmissionCoordinator["activate"]>[0]) {
    const result = activateConnection(this.state, input);
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }

  async abortPending(input: Parameters<ConnectionAdmissionCoordinator["abortPending"]>[0]) {
    const result = abortPendingConnection(this.state, input);
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }

  async getConnection(connectionId: string): Promise<ConnectionRecord | null> {
    const record = this.state.connections[connectionId];
    const copy = record ? { ...record } : null;
    this.readbackCalls += 1;
    return this.readbackOverride && this.readbackCalls >= 2
      ? this.readbackOverride(copy)
      : copy;
  }
}

class MemoryQuotaLedger implements ConnectionAdmissionQuotaLedger {
  state: QuotaLedgerState;
  readbackOverride: ((state: QuotaLedgerState | null) => QuotaLedgerState | null) | null = null;
  private readbackCalls = 0;

  constructor(subscriptionId: string, limitBytes = 10_000) {
    this.state = createQuotaLedger(subscriptionId, limitBytes, NOW + 3_600_000);
  }

  async admitSession(input: Parameters<ConnectionAdmissionQuotaLedger["admitSession"]>[0]) {
    const result = admitQuotaSession(this.state, input);
    if (result.ok) this.state = result.state;
    return result;
  }

  async getState(): Promise<QuotaLedgerState | null> {
    const copy = structuredClone(this.state);
    this.readbackCalls += 1;
    return this.readbackOverride && this.readbackCalls >= 2
      ? this.readbackOverride(copy)
      : copy;
  }

  async closeSession(sessionId: string): Promise<QuotaResult<QuotaSession>> {
    const result = closeQuotaSession(this.state, sessionId);
    if (result.ok) this.state = result.state;
    return result;
  }
}

class MemoryPreparedBridge implements PreparedWebSocketTcpBridge {
  state: "prepared" | "running" | "stopped" = "prepared";
  readonly done: Promise<PreparedRelayTerminalResult> = Promise.resolve({
    reason: "local_close",
    started: false,
    uncertain: false,
    grantId: null,
    closeEvidence: null,
    bytesUp: 0,
    bytesDown: 0,
    totalBytes: 0
  });
  grant: VerifiedRelayByteGrant | null = null;
  nextResult: RelayStartResult = { started: true, grantId: "grant-orchestrator-0001" };

  start(grant: VerifiedRelayByteGrant): RelayStartResult {
    this.grant = { ...grant };
    if (this.nextResult.started) this.state = "running";
    return this.nextResult;
  }

  close(): void {
    this.state = "stopped";
  }
}

function setup(limitBytes = 10_000) {
  const input = request();
  const coordinator = new MemoryCoordinator(input.workerId);
  const ledger = new MemoryQuotaLedger(input.subscriptionId, limitBytes);
  const bridge = new MemoryPreparedBridge();
  return { input, coordinator, ledger, bridge };
}

describe("Relay admission authoritative start barrier", () => {
  it("starts only from matching authoritative state and uses grantedBytes, not requestedBytes", async () => {
    const { input, coordinator, ledger, bridge } = setup(300);
    const result = await admitAndStartRelay(
      coordinator,
      ledger,
      bridge,
      input,
      () => NOW + 1
    );

    expect(result).toMatchObject({
      status: "started",
      grantId: input.grantId,
      grantedBytes: 300,
      expiresAtMs: input.grantExpiresAtMs,
      connection: { state: "active", fencingToken: input.fencingToken }
    });
    expect(bridge.grant).toMatchObject({
      grantId: input.grantId,
      limitBytes: 300,
      sessionId: input.quotaSessionId,
      subscriptionId: input.subscriptionId,
      fencingToken: input.fencingToken,
      assignmentId: input.assignmentId,
      workerId: input.workerId,
      sourceInstanceId: input.sourceInstanceId,
      measurementEpoch: input.measurementEpoch,
      connectionId: input.connectionId
    });
    expect(bridge.grant?.limitBytes).toBeLessThan(input.requestedBytes);
  });

  it("does not start when Coordinator readback has a stale fencing token", async () => {
    const { input, coordinator, ledger, bridge } = setup();
    coordinator.readbackOverride = record => record
      ? { ...record, fencingToken: input.fencingToken - 1 }
      : null;

    const result = await admitAndStartRelay(coordinator, ledger, bridge, input, () => NOW + 1);

    expect(result).toMatchObject({
      status: "uncertain",
      stage: "coordinator_readback",
      code: "active_connection_identity_mismatch"
    });
    expect(bridge.grant).toBeNull();
  });

  it("does not start when the authoritative grant is no longer open", async () => {
    const { input, coordinator, ledger, bridge } = setup();
    ledger.readbackOverride = state => {
      if (!state) return null;
      state.grants[input.grantId].status = "uncertain";
      return state;
    };

    const result = await admitAndStartRelay(coordinator, ledger, bridge, input, () => NOW + 1);

    expect(result).toMatchObject({
      status: "uncertain",
      stage: "quota_readback",
      code: "active_session_or_open_grant_mismatch"
    });
    expect(bridge.grant).toBeNull();
  });

  it("does not start when the grant expires between admission and readback", async () => {
    const { input, coordinator, ledger, bridge } = setup();

    const result = await admitAndStartRelay(
      coordinator,
      ledger,
      bridge,
      input,
      () => input.grantExpiresAtMs
    );

    expect(result).toMatchObject({
      status: "uncertain",
      stage: "quota_readback",
      code: "active_session_or_open_grant_mismatch"
    });
    expect(bridge.grant).toBeNull();
  });

  it("keeps an activated Coordinator occupied when bridge start rejects", async () => {
    const { input, coordinator, ledger, bridge } = setup();
    bridge.nextResult = { started: false, reason: "grant_identity_mismatch" };

    const result = await admitAndStartRelay(coordinator, ledger, bridge, input, () => NOW + 1);

    expect(result).toMatchObject({
      status: "uncertain",
      stage: "relay_start",
      code: "grant_identity_mismatch"
    });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("active");
  });
});
