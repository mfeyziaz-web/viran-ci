import { describe, expect, it } from "vitest";
import {
  activateConnection,
  beginConnectionClose,
  confirmConnectionClose,
  createConnectionCoordinator,
  reserveConnection,
  type ConnectionCoordinatorState,
  type ConnectionRecord
} from "../src/providers/worker-native/connection-coordinator-model";
import {
  admitQuotaSession,
  createQuotaLedger,
  markByteGrantUncertain,
  settleByteGrant,
  type ByteGrant,
  type QuotaLedgerState,
  type QuotaResult
} from "../src/providers/worker-native/quota-ledger-model";
import type { PreparedRelayTerminalResult } from "../src/providers/worker-native/prepared-websocket-tcp-bridge";
import {
  settleAndCloseRelay,
  type RelayTerminalCoordinator,
  type RelayTerminalIdentity,
  type RelayTerminalQuotaLedger
} from "../src/providers/worker-native/relay-terminal-orchestrator";

const NOW = Date.now();
const identity: RelayTerminalIdentity = {
  connectionId: "terminal-connection-0001",
  workerId: "terminal-worker-0001",
  assignmentId: "terminal-assignment-0001",
  subscriptionId: "terminal-subscription-0001",
  quotaSessionId: "terminal-session-0001",
  sourceInstanceId: "terminal-source-0001",
  measurementEpoch: "terminal-epoch-0001",
  fencingToken: 17,
  grantId: "terminal-grant-0001"
};

function makeTerminal(overrides: Partial<PreparedRelayTerminalResult> = {}): PreparedRelayTerminalResult {
  return {
    reason: "websocket_clean_peer_close",
    started: true,
    uncertain: false,
    grantId: identity.grantId,
    closeEvidence: {
      connectionId: identity.connectionId,
      fencingToken: identity.fencingToken,
      classification: "clean_peer_close",
      code: 1000,
      wasClean: true,
      reason: "peer closed cleanly",
      observedAtMs: NOW
    },
    bytesUp: 120,
    bytesDown: 280,
    totalBytes: 400,
    ...overrides
  };
}

class MemoryCoordinator implements RelayTerminalCoordinator {
  state: ConnectionCoordinatorState;
  beginCalls = 0;
  confirmCalls = 0;

  constructor() {
    this.state = createConnectionCoordinator(identity.workerId);
    const reserved = reserveConnection(this.state, {
      connectionId: identity.connectionId,
      assignmentId: identity.assignmentId,
      subscriptionId: identity.subscriptionId,
      quotaSessionId: identity.quotaSessionId,
      sourceInstanceId: identity.sourceInstanceId,
      measurementEpoch: identity.measurementEpoch,
      commandId: "terminal-reserve-command",
      payloadHash: "terminal-reserve-payload",
      nowMs: NOW - 10,
      pendingExpiresAtMs: NOW + 10_000,
      fencingToken: identity.fencingToken,
      workerId: identity.workerId
    });
    if (!reserved.ok) throw new Error(reserved.code);
    this.state = reserved.state;
    const active = activateConnection(this.state, {
      connectionId: identity.connectionId,
      commandId: "terminal-activate-command",
      payloadHash: "terminal-activate-payload",
      fencingToken: identity.fencingToken,
      nowMs: NOW - 5,
      leaseExpiresAtMs: NOW + 60_000
    });
    if (!active.ok) throw new Error(active.code);
    this.state = active.state;
  }

  async getConnection(connectionId: string): Promise<ConnectionRecord | null> {
    const record = this.state.connections[connectionId];
    return record ? { ...record } : null;
  }

  async beginClose(input: Parameters<RelayTerminalCoordinator["beginClose"]>[0]) {
    this.beginCalls += 1;
    const result = beginConnectionClose(this.state, input);
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }

  async confirmClose(input: Parameters<RelayTerminalCoordinator["confirmClose"]>[0]) {
    this.confirmCalls += 1;
    const result = confirmConnectionClose(this.state, input);
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }
}

class MemoryQuota implements RelayTerminalQuotaLedger {
  state: QuotaLedgerState;
  loseSettlementResponse = false;

  constructor() {
    this.state = createQuotaLedger(identity.subscriptionId, 5_000, NOW + 3_600_000);
    const admitted = admitQuotaSession(this.state, {
      sessionId: identity.quotaSessionId,
      assignmentId: identity.assignmentId,
      workerId: identity.workerId,
      sourceInstanceId: identity.sourceInstanceId,
      measurementEpoch: identity.measurementEpoch,
      grantId: identity.grantId,
      requestedBytes: 1_000,
      nowMs: NOW - 1,
      issuedAtMs: NOW - 1,
      expiresAtMs: NOW + 30_000,
      reportingCutoffAtMs: NOW + 600_000
    });
    if (!admitted.ok) throw new Error(admitted.code);
    this.state = admitted.state;
  }

  async getState(): Promise<QuotaLedgerState | null> {
    return structuredClone(this.state);
  }

  async settleGrant(input: Parameters<RelayTerminalQuotaLedger["settleGrant"]>[0]): Promise<QuotaResult<ByteGrant>> {
    const grant = this.state.grants[input.grantId];
    const result = settleByteGrant(this.state, {
      ...input,
      settledAtMs: Math.max(Date.now(), input.observedAtMs)
    });
    if (result.ok) this.state = result.state;
    if (this.loseSettlementResponse && result.ok) throw new Error("simulated lost response");
    return result;
  }

  async markGrantUncertain(grantId: string): Promise<QuotaResult<ByteGrant>> {
    const result = markByteGrantUncertain(this.state, grantId);
    if (result.ok) this.state = result.state;
    return result;
  }
}

describe("Relay terminal settlement and close orchestration", () => {
  it("settles actual bidirectional usage before releasing the Coordinator slot", async () => {
    const coordinator = new MemoryCoordinator();
    const quota = new MemoryQuota();

    const result = await settleAndCloseRelay(coordinator, quota, identity, makeTerminal());

    expect(result).toMatchObject({
      status: "closed",
      grantId: identity.grantId,
      bytesUp: 120,
      bytesDown: 280
    });
    expect(coordinator.state.connections[identity.connectionId]?.state).toBe("closed");
    expect(quota.state.grants[identity.grantId]?.status).toBe("settled");
    expect(quota.state.consumedBytes).toBe(400);
    expect(quota.state.reservedBytes).toBe(0);
    expect(coordinator.beginCalls).toBe(1);
    expect(coordinator.confirmCalls).toBe(1);
  });

  it("preserves quota reservation and Coordinator occupancy for abnormal transport termination", async () => {
    const coordinator = new MemoryCoordinator();
    const quota = new MemoryQuota();
    const terminal = makeTerminal({
      reason: "websocket_abnormal_close",
      uncertain: true,
      closeEvidence: {
        ...makeTerminal().closeEvidence!,
        classification: "abnormal_peer_close",
        code: 1006,
        wasClean: false
      }
    });

    const result = await settleAndCloseRelay(coordinator, quota, identity, terminal);

    expect(result).toMatchObject({ status: "uncertain", stage: "transport_terminal" });
    expect(coordinator.state.connections[identity.connectionId]?.state).toBe("active");
    expect(quota.state.grants[identity.grantId]?.status).toBe("uncertain");
    expect(quota.state.reservedBytes).toBe(1_000);
    expect(quota.state.consumedBytes).toBe(0);
    expect(coordinator.confirmCalls).toBe(0);
  });

  it("reconciles a lost settlement response by exact authoritative readback", async () => {
    const coordinator = new MemoryCoordinator();
    const quota = new MemoryQuota();
    quota.loseSettlementResponse = true;

    const result = await settleAndCloseRelay(coordinator, quota, identity, makeTerminal());

    expect(result.status).toBe("closed");
    expect(coordinator.state.connections[identity.connectionId]?.state).toBe("closed");
    expect(quota.state.consumedBytes).toBe(400);
    expect(quota.state.reservedBytes).toBe(0);
  });

  it("does not close when the terminal byte counters do not reconcile", async () => {
    const coordinator = new MemoryCoordinator();
    const quota = new MemoryQuota();

    const result = await settleAndCloseRelay(
      coordinator,
      quota,
      identity,
      makeTerminal({ totalBytes: 401 })
    );

    expect(result).toMatchObject({ status: "uncertain", code: "clean_peer_close_evidence_required" });
    expect(coordinator.state.connections[identity.connectionId]?.state).toBe("active");
    expect(coordinator.confirmCalls).toBe(0);
  });
});
