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
import {
  admitConnection,
  type AdmissionSagaRequest,
  type ConnectionAdmissionCoordinator,
  type ConnectionAdmissionQuotaLedger
} from "../src/providers/worker-native/connection-admission-saga";

const NOW = 1_900_000_000_000;

function request(overrides: Partial<AdmissionSagaRequest> = {}): AdmissionSagaRequest {
  return {
    requestId: "admission-request-0001",
    workerId: "worker-saga-0001",
    assignmentId: "assignment-saga-0001",
    subscriptionId: "subscription-saga-0001",
    connectionId: "connection-saga-0001",
    quotaSessionId: "quota-session-saga-0001",
    sourceInstanceId: "source-instance-saga-0001",
    measurementEpoch: "measurement-epoch-saga-0001",
    grantId: "grant-saga-0001",
    requestedBytes: 1024,
    nowMs: NOW,
    pendingExpiresAtMs: NOW + 10_000,
    fencingToken: 1,
    grantIssuedAtMs: NOW,
    grantExpiresAtMs: NOW + 20_000,
    grantReportingCutoffAtMs: NOW + 620_000,
    leaseExpiresAtMs: NOW + 30_000,
    ...overrides
  };
}

class MemoryCoordinator implements ConnectionAdmissionCoordinator {
  state: ConnectionCoordinatorState;
  failActivation = false;
  throwActivation = false;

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
    if (this.throwActivation) throw new Error("simulated lost activation response");
    if (this.failActivation) return { ok: false as const, code: "simulated_activation_rejection" };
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
    return record ? { ...record } : null;
  }
}

class MemoryQuotaLedger implements ConnectionAdmissionQuotaLedger {
  state: QuotaLedgerState;
  throwAdmit = false;
  throwRead = false;
  throwCloseAfterCommit = false;

  constructor(limitBytes = 10_000) {
    this.state = createQuotaLedger("subscription-saga-0001", limitBytes, NOW + 3_600_000);
  }

  async admitSession(input: Parameters<ConnectionAdmissionQuotaLedger["admitSession"]>[0]) {
    if (this.throwAdmit) { this.throwRead = true; throw new Error("simulated lost admission response"); }
    const result = admitQuotaSession(this.state, input);
    if (result.ok) this.state = result.state;
    return result;
  }

  async getState(): Promise<QuotaLedgerState> {
    if (this.throwRead) throw new Error("simulated unavailable ledger read");
    return this.state;
  }

  async closeSession(sessionId: string): Promise<QuotaResult<QuotaSession>> {
    const result = closeQuotaSession(this.state, sessionId);
    if (result.ok) this.state = result.state;
    if (this.throwCloseAfterCommit) throw new Error("simulated lost close response");
    return result;
  }
}

describe("trusted pre-Relay Connection Admission Saga", () => {
  it("reserves, admits quota, then activates; retry is idempotent", async () => {
    const input = request();
    const coordinator = new MemoryCoordinator(input.workerId);
    const ledger = new MemoryQuotaLedger();

    const first = await admitConnection(coordinator, ledger, input);
    expect(first).toMatchObject({
      status: "admitted",
      connection: { state: "active", connectionId: input.connectionId },
      quota: { session: { status: "active" }, grant: { status: "open", sequence: 1 } },
      replayed: false
    });

    const retry = await admitConnection(coordinator, ledger, input);
    expect(retry).toMatchObject({
      status: "admitted",
      connection: { state: "active" },
      replayed: true
    });
    expect(Object.keys(coordinator.state.connections)).toHaveLength(1);
    expect(Object.keys(ledger.state.sessions)).toHaveLength(1);
    expect(Object.keys(ledger.state.grants)).toHaveLength(1);
  });

  it("aborts pending reservation when quota rejects without creating a session or grant", async () => {
    const input = request({
      nowMs: NOW + 4_000_000,
      pendingExpiresAtMs: NOW + 4_010_000,
      grantIssuedAtMs: NOW + 4_000_000,
      grantExpiresAtMs: NOW + 4_020_000,
      grantReportingCutoffAtMs: NOW + 4_620_000,
      leaseExpiresAtMs: NOW + 4_030_000
    });
    const coordinator = new MemoryCoordinator(input.workerId);
    const ledger = new MemoryQuotaLedger(10);

    const result = await admitConnection(coordinator, ledger, input);
    expect(result).toMatchObject({ status: "aborted", code: "subscription_expired" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("aborted");
    expect(Object.keys(ledger.state.sessions)).toHaveLength(0);
    expect(Object.keys(ledger.state.grants)).toHaveLength(0);
  });

  it("keeps the pending slot when quota admission outcome and ledger state are unknown", async () => {
    const input = request();
    const coordinator = new MemoryCoordinator(input.workerId);
    const ledger = new MemoryQuotaLedger();
    ledger.throwAdmit = true;

    const result = await admitConnection(coordinator, ledger, input);
    expect(result).toMatchObject({ status: "uncertain", stage: "quota_admit" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("pending");
    expect(Object.keys(ledger.state.sessions)).toHaveLength(0);
  });

  it("does not compensate after an ambiguous activation response", async () => {
    const input = request();
    const coordinator = new MemoryCoordinator(input.workerId);
    coordinator.throwActivation = true;
    const ledger = new MemoryQuotaLedger();

    const result = await admitConnection(coordinator, ledger, input);
    expect(result).toMatchObject({ status: "uncertain", stage: "coordinator_activate" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("pending");
    expect(ledger.state.sessions[input.quotaSessionId]?.status).toBe("active");
    expect(ledger.state.grants[input.grantId]?.status).toBe("open");
  });

  it("marks quota uncertain before aborting when activation is definitively rejected", async () => {
    const input = request();
    const coordinator = new MemoryCoordinator(input.workerId);
    coordinator.failActivation = true;
    const ledger = new MemoryQuotaLedger();

    const result = await admitConnection(coordinator, ledger, input);
    expect(result).toMatchObject({ status: "aborted", code: "simulated_activation_rejection" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("aborted");
    expect(ledger.state.sessions[input.quotaSessionId]?.status).toBe("uncertain");
    expect(ledger.state.grants[input.grantId]?.status).toBe("uncertain");
    expect(ledger.state.reservedBytes).toBe(input.requestedBytes);
  });

  it("retries an uncertain quota compensation and then safely aborts the pending slot", async () => {
    const input = request();
    const coordinator = new MemoryCoordinator(input.workerId);
    coordinator.failActivation = true;
    const ledger = new MemoryQuotaLedger();
    ledger.throwCloseAfterCommit = true;

    const first = await admitConnection(coordinator, ledger, input);
    expect(first).toMatchObject({ status: "uncertain", stage: "quota_compensation" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("pending");
    expect(ledger.state.sessions[input.quotaSessionId]?.status).toBe("uncertain");
    expect(ledger.state.grants[input.grantId]?.status).toBe("uncertain");

    ledger.throwCloseAfterCommit = false;
    const retry = await admitConnection(coordinator, ledger, input);
    expect(retry).toMatchObject({ status: "aborted", code: "quota_compensation_replayed" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("aborted");
    expect(ledger.state.reservedBytes).toBe(input.requestedBytes);
  });

  it("refuses to proceed when a reused request identity has conflicting quota state", async () => {
    const input = request();
    const coordinator = new MemoryCoordinator(input.workerId);
    const ledger = new MemoryQuotaLedger();
    ledger.state.sessions[input.quotaSessionId] = {
      sessionId: input.quotaSessionId,
      assignmentId: "different-assignment",
      workerId: input.workerId,
      sourceInstanceId: input.sourceInstanceId,
      measurementEpoch: input.measurementEpoch,
      status: "active",
      lastSequence: 0
    };

    const result = await admitConnection(coordinator, ledger, input);
    expect(result).toMatchObject({ status: "uncertain", stage: "quota_identity" });
    expect(coordinator.state.connections[input.connectionId]?.state).toBe("pending");
  });
});
