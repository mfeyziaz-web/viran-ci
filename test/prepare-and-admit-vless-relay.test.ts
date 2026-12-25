import { describe, expect, it } from "vitest";
import {
  activateConnection,
  abortPendingConnection,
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
import type {
  PreparedWebSocketTcpBridge,
  RelayConnectionIdentity,
  RelayStartResult,
  VerifiedRelayByteGrant
} from "../src/providers/worker-native/prepared-websocket-tcp-bridge";
import type { PreparedRelayTerminalResult } from "../src/providers/worker-native/prepared-websocket-tcp-bridge";
import type { RelayWebSocket, TcpRelaySocket } from "../src/providers/worker-native/websocket-tcp-bridge";
import type { TcpConnect, TcpSocketLike } from "../src/providers/worker-native/tcp-socket-opener";
import type { AuthenticatedVlessIdentity } from "../src/providers/worker-native/vless-authentication";
import type { VlessTcpRequest } from "../src/providers/worker-native/vless";
import { prepareAndAdmitVlessRelay } from "../src/services/prepare-and-admit-vless-relay";

const NOW = 1_900_000_000_000;
const HOST = "8.8.8.8";

function admissionRequest(overrides: Partial<AdmissionSagaRequest> = {}): AdmissionSagaRequest {
  return {
    requestId: "d3c-request-0001",
    workerId: "d3c-worker-0001",
    assignmentId: "d3c-assignment-0001",
    subscriptionId: "d3c-subscription-0001",
    connectionId: "d3c-connection-0001",
    quotaSessionId: "d3c-session-0001",
    sourceInstanceId: "d3c-source-0001",
    measurementEpoch: "d3c-epoch-0001",
    grantId: "d3c-grant-0001",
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

function authenticated(input = admissionRequest()): AuthenticatedVlessIdentity {
  return {
    credentialId: "d3c-credential-0001",
    credentialVersion: 1,
    subscriptionId: input.subscriptionId,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    vlessUserId: "00112233-4455-6677-8899-aabbccddeeff",
    expiresAt: NOW + 60_000
  };
}

const vlessRequest: VlessTcpRequest = {
  version: 0,
  userId: "00112233-4455-6677-8899-aabbccddeeff",
  command: "tcp",
  host: HOST,
  port: 443,
  headerLength: 23,
  initialPayload: new Uint8Array([0xaa, 0xbb])
};

class MemoryCoordinator implements ConnectionAdmissionCoordinator {
  state: ConnectionCoordinatorState;
  private reads = 0;
  corruptFinalReadback = false;
  constructor(workerId: string, private events: string[]) {
    this.state = createConnectionCoordinator(workerId);
  }
  async reserve(input: Parameters<ConnectionAdmissionCoordinator["reserve"]>[0]) {
    this.events.push("coordinator.reserve");
    const result = reserveConnection(this.state, { ...input, workerId: this.state.workerId });
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }
  async activate(input: Parameters<ConnectionAdmissionCoordinator["activate"]>[0]) {
    this.events.push("coordinator.activate");
    const result = activateConnection(this.state, input);
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }
  async abortPending(input: Parameters<ConnectionAdmissionCoordinator["abortPending"]>[0]) {
    this.events.push("coordinator.abort");
    const result = abortPendingConnection(this.state, input);
    if (result.ok) this.state = result.state;
    return result.ok
      ? { ok: true as const, value: result.value, replayed: result.replayed }
      : { ok: false as const, code: result.code };
  }
  async getConnection(id: string): Promise<ConnectionRecord | null> {
    this.events.push("coordinator.read");
    this.reads += 1;
    const record = this.state.connections[id];
    if (!record) return null;
    const copy = { ...record };
    return this.corruptFinalReadback && this.reads >= 2
      ? { ...copy, fencingToken: copy.fencingToken - 1 }
      : copy;
  }
}

class MemoryLedger implements ConnectionAdmissionQuotaLedger {
  state: QuotaLedgerState;
  constructor(subscriptionId: string, private events: string[]) {
    this.state = createQuotaLedger(subscriptionId, 300, NOW + 3_600_000);
  }
  async admitSession(input: Parameters<ConnectionAdmissionQuotaLedger["admitSession"]>[0]) {
    this.events.push("ledger.admit");
    const result = admitQuotaSession(this.state, input);
    if (result.ok) this.state = result.state;
    return result;
  }
  async getState(): Promise<QuotaLedgerState | null> {
    this.events.push("ledger.read");
    return structuredClone(this.state);
  }
  async closeSession(id: string): Promise<QuotaResult<QuotaSession>> {
    this.events.push("ledger.close");
    const result = closeQuotaSession(this.state, id);
    if (result.ok) this.state = result.state;
    return result;
  }
}

class MemoryBridge implements PreparedWebSocketTcpBridge {
  state: "prepared" | "running" | "stopped" = "prepared";
  readonly done: Promise<PreparedRelayTerminalResult> = Promise.resolve({
    reason: "local_close", started: false, uncertain: false, grantId: null,
    closeEvidence: null, bytesUp: 0, bytesDown: 0, totalBytes: 0
  });
  grant: VerifiedRelayByteGrant | null = null;
  constructor(private events: string[], private onStart: () => void, private socket: TcpRelaySocket) {}
  start(grant: VerifiedRelayByteGrant): RelayStartResult {
    this.events.push("bridge.start");
    this.onStart();
    this.grant = grant;
    this.state = "running";
    return { started: true, grantId: grant.grantId };
  }
  close(): void {
    this.events.push("bridge.close");
    this.state = "stopped";
    this.socket.close();
  }
}

function socketFixture(events: string[]) {
  const readable = new ReadableStream<Uint8Array>({ start() {} });
  const writable = new WritableStream<Uint8Array>({ write() {} });
  const socket: TcpSocketLike = {
    readable, writable, opened: Promise.resolve(),
    close() { events.push("socket.close"); }
  };
  const connectTcp: TcpConnect = (address, options) => {
    events.push("socket.open");
    expect(address).toEqual({ hostname: HOST, port: 443 });
    expect(options).toEqual({ secureTransport: "off", allowHalfOpen: false });
    return socket;
  };
  return { socket, connectTcp };
}

function setup(input = admissionRequest()) {
  const events: string[] = [];
  const coordinator = new MemoryCoordinator(input.workerId, events);
  const ledger = new MemoryLedger(input.subscriptionId, events);
  const { connectTcp } = socketFixture(events);
  let bridge: MemoryBridge | null = null;
  const createBridge = (
    _webSocket: RelayWebSocket,
    socket: TcpRelaySocket,
    _identity: RelayConnectionIdentity
  ) => {
    events.push("bridge.prepare");
    bridge = new MemoryBridge(events, () => {
      expect(coordinator.state.connections[input.connectionId]?.state).toBe("active");
    }, socket);
    return bridge;
  };
  const ensureQuotaLedger = async (nowMs: number) => {
    events.push("ledger.provision");
    expect(nowMs).toBe(input.nowMs);
    return {
      status: "provisioned" as const,
      subscriptionId: input.subscriptionId,
      ledgerKey: `subscription:${input.subscriptionId}`
    };
  };
  return {
    input, events, coordinator, ledger, connectTcp, createBridge, ensureQuotaLedger,
    get bridge() { return bridge; }
  };
}

const webSocket = {} as RelayWebSocket;

describe("D3-C prepared socket and admission composition", () => {
  it("prepares a policy-checked socket and bridge before admission, then starts only after active readback", async () => {
    const s = setup();
    const result = await prepareAndAdmitVlessRelay({
      authenticated: authenticated(s.input),
      request: vlessRequest,
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: s.ensureQuotaLedger,
      connectTcp: s.connectTcp,
      createBridge: s.createBridge,
      now: () => NOW + 1
    });

    expect(result.status).toBe("started");
    expect(s.events.indexOf("ledger.provision")).toBeLessThan(s.events.indexOf("socket.open"));
    expect(s.events.indexOf("socket.open")).toBeLessThan(s.events.indexOf("bridge.prepare"));
    expect(s.events.indexOf("bridge.prepare")).toBeLessThan(s.events.indexOf("coordinator.reserve"));
    expect(s.events.indexOf("coordinator.activate")).toBeLessThan(s.events.indexOf("bridge.start"));
    expect(s.bridge?.grant?.limitBytes).toBe(300);
    expect(s.bridge?.grant?.limitBytes).toBeLessThan(s.input.requestedBytes);
    expect(s.events).not.toContain("socket.close");
  });

  it("rejects mismatched authenticated Worker/Assignment/Subscription before opening a socket", async () => {
    const s = setup();
    const result = await prepareAndAdmitVlessRelay({
      authenticated: { ...authenticated(s.input), workerId: "different-worker" },
      request: vlessRequest,
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: s.ensureQuotaLedger,
      connectTcp: s.connectTcp,
      createBridge: s.createBridge
    });
    expect(result).toEqual({
      status: "rejected", stage: "identity", code: "authenticated_identity_mismatch"
    });
    expect(s.events).toEqual([]);
  });

  it("rejects unsafe DNS answers before dialing or reserving Coordinator capacity", async () => {
    const s = setup();
    const result = await prepareAndAdmitVlessRelay({
      authenticated: authenticated(s.input),
      request: { ...vlessRequest, host: "relay.example" },
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: s.ensureQuotaLedger,
      connectTcp: s.connectTcp,
      resolver: {
        async resolve4() { return [HOST]; },
        async resolve6() { return ["127.0.0.1"]; }
      },
      createBridge: s.createBridge
    });
    expect(result).toMatchObject({
      status: "rejected", stage: "destination_policy", code: "unsafe_dns_answer"
    });
    expect(s.events).toEqual(["ledger.provision"]);
  });

  it("keeps an uncertain Coordinator occupied and closes only the local prepared bridge when readback mismatches", async () => {
    const s = setup();
    s.coordinator.corruptFinalReadback = true;
    const result = await prepareAndAdmitVlessRelay({
      authenticated: authenticated(s.input),
      request: vlessRequest,
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: s.ensureQuotaLedger,
      connectTcp: s.connectTcp,
      createBridge: s.createBridge,
      now: () => NOW + 1
    });
    expect(result).toMatchObject({
      status: "uncertain", stage: "coordinator_readback",
      code: "active_connection_identity_mismatch"
    });
    expect(s.coordinator.state.connections[s.input.connectionId]?.state).toBe("active");
    expect(s.bridge?.state).toBe("stopped");
    expect(s.events).toContain("socket.close");
    expect(s.events).not.toContain("bridge.start");
  });

  it("fails closed before opening a socket when quota ledger provisioning is pending", async () => {
    const s = setup();
    const result = await prepareAndAdmitVlessRelay({
      authenticated: authenticated(s.input),
      request: vlessRequest,
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: async () => ({
        status: "pending",
        subscriptionId: s.input.subscriptionId,
        code: "durable_object_unavailable"
      }),
      connectTcp: s.connectTcp,
      createBridge: s.createBridge
    });
    expect(result).toEqual({
      status: "uncertain",
      stage: "quota_ledger_provisioning",
      code: "durable_object_unavailable"
    });
    expect(s.events).toEqual([]);
  });

  it("rejects inactive subscriptions before opening a socket or reserving capacity", async () => {
    const s = setup();
    const result = await prepareAndAdmitVlessRelay({
      authenticated: authenticated(s.input),
      request: vlessRequest,
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: async () => ({
        status: "rejected",
        code: "subscription_inactive"
      }),
      connectTcp: s.connectTcp,
      createBridge: s.createBridge
    });
    expect(result).toEqual({
      status: "rejected",
      stage: "quota_ledger_provisioning",
      code: "subscription_inactive"
    });
    expect(s.events).toEqual([]);
  });

  it("does not reserve capacity when TCP socket opening fails", async () => {
    const s = setup();
    const failingConnect: TcpConnect = () => {
      s.events.push("socket.open_failed");
      throw new Error("connect failed");
    };
    const result = await prepareAndAdmitVlessRelay({
      authenticated: authenticated(s.input),
      request: vlessRequest,
      webSocket,
      admission: s.input,
      coordinator: s.coordinator,
      quotaLedger: s.ledger,
      ensureQuotaLedger: s.ensureQuotaLedger,
      connectTcp: failingConnect,
      createBridge: s.createBridge
    });
    expect(result).toEqual({
      status: "rejected", stage: "destination_open", code: "tcp_socket_open_failed"
    });
    expect(s.events).toEqual(["ledger.provision", "socket.open_failed"]);
    expect(s.coordinator.state.connections[s.input.connectionId]).toBeUndefined();
  });
});
