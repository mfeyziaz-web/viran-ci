import {
  admitAndStartRelay,
  type RelayAdmissionStartResult
} from "../providers/worker-native/relay-admission-orchestrator";
import type {
  AdmissionSagaRequest,
  ConnectionAdmissionCoordinator,
  ConnectionAdmissionQuotaLedger
} from "../providers/worker-native/connection-admission-saga";
import {
  createPreparedWebSocketTcpBridge,
  type PreparedWebSocketTcpBridge,
  type RelayConnectionIdentity
} from "../providers/worker-native/prepared-websocket-tcp-bridge";
import type { RelayWebSocket, TcpRelaySocket } from "../providers/worker-native/websocket-tcp-bridge";
import {
  openPolicyCheckedTcpSocket,
  type TcpConnect,
  type TcpSocketLike
} from "../providers/worker-native/tcp-socket-opener";
import type { TcpDnsResolver } from "../providers/worker-native/dns-destination-resolver";
import type { AuthenticatedVlessIdentity } from "../providers/worker-native/vless-authentication";
import type { VlessTcpRequest } from "../providers/worker-native/vless";
import type { QuotaLedgerProvisioningResult } from "./quota-ledger-provisioning";

export type InternalRelayPreparationResult =
  | {
      status: "started";
      destination: { canonicalHost: string; port: 80 | 443 };
      admission: Extract<RelayAdmissionStartResult, { status: "started" }>;
      bridge: PreparedWebSocketTcpBridge;
    }
  | {
      status: "rejected" | "uncertain";
      stage: string;
      code: string;
      bridge?: PreparedWebSocketTcpBridge;
    };

export type InternalRelayBridgeFactory = (
  webSocket: RelayWebSocket,
  tcpSocket: TcpRelaySocket,
  identity: RelayConnectionIdentity
) => PreparedWebSocketTcpBridge;

export interface PrepareAndAdmitVlessRelayInput {
  authenticated: AuthenticatedVlessIdentity;
  request: VlessTcpRequest;
  webSocket: RelayWebSocket;
  admission: AdmissionSagaRequest;
  coordinator: ConnectionAdmissionCoordinator;
  quotaLedger: ConnectionAdmissionQuotaLedger;
  ensureQuotaLedger(nowMs: number): Promise<QuotaLedgerProvisioningResult>;
  connectTcp: TcpConnect;
  resolver?: TcpDnsResolver;
  createBridge?: InternalRelayBridgeFactory;
  now?: () => number;
}

function identityMatches(
  authenticated: AuthenticatedVlessIdentity,
  request: VlessTcpRequest,
  admission: AdmissionSagaRequest
): boolean {
  return request.command === "tcp" &&
    authenticated.workerId === admission.workerId &&
    authenticated.assignmentId === admission.assignmentId &&
    authenticated.subscriptionId === admission.subscriptionId &&
    (authenticated.expiresAt === null ||
      authenticated.expiresAt > admission.nowMs) &&
    typeof request.host === "string" &&
    request.host.length > 0 &&
    Number.isInteger(request.port) &&
    request.port > 0 &&
    request.port <= 65535;
}

function relayIdentity(input: AdmissionSagaRequest): RelayConnectionIdentity {
  return {
    sessionId: input.quotaSessionId,
    subscriptionId: input.subscriptionId,
    fencingToken: input.fencingToken,
    assignmentId: input.assignmentId,
    workerId: input.workerId,
    sourceInstanceId: input.sourceInstanceId,
    measurementEpoch: input.measurementEpoch,
    connectionId: input.connectionId
  };
}

function adaptSocket(socket: TcpSocketLike): TcpRelaySocket {
  return {
    readable: socket.readable,
    writable: socket.writable,
    close() {
      void Promise.resolve().then(() => socket.close()).catch(() => undefined);
    }
  };
}

function closeBridge(bridge: PreparedWebSocketTcpBridge | null): void {
  if (!bridge) return;
  try {
    bridge.close();
  } catch {
    // Coordinator occupancy is released only by authoritative terminal proof.
  }
}

/**
 * D3-D prerequisite composition: prove the subscription's deterministic
 * Quota Ledger exists and matches its D1 commercial snapshot before opening a
 * destination socket or reserving a Coordinator slot. Admission then uses the
 * same ledger namespace identity. Grant sizing and lifetime remain trusted
 * caller inputs; this function does not infer them from quota or duration.
 *
 * This is still not a Worker route and does not forward the initial VLESS
 * payload, settle usage, or release Coordinator capacity.
 */
export async function prepareAndAdmitVlessRelay(
  input: PrepareAndAdmitVlessRelayInput
): Promise<InternalRelayPreparationResult> {
  if (!identityMatches(input.authenticated, input.request, input.admission)) {
    return { status: "rejected", stage: "identity", code: "authenticated_identity_mismatch" };
  }

  let provisioning: QuotaLedgerProvisioningResult;
  try {
    provisioning = await input.ensureQuotaLedger(input.admission.nowMs);
  } catch {
    return { status: "uncertain", stage: "quota_ledger_provisioning", code: "provisioning_result_unknown" };
  }
  if (provisioning.status === "pending") {
    return { status: "uncertain", stage: "quota_ledger_provisioning", code: provisioning.code };
  }
  if (provisioning.status === "rejected") {
    return { status: "rejected", stage: "quota_ledger_provisioning", code: provisioning.code };
  }
  if (provisioning.subscriptionId !== input.admission.subscriptionId ||
      provisioning.ledgerKey !== `subscription:${input.admission.subscriptionId}`) {
    return { status: "uncertain", stage: "quota_ledger_provisioning", code: "provisioning_identity_mismatch" };
  }

  let opened: Awaited<ReturnType<typeof openPolicyCheckedTcpSocket>>;
  try {
    opened = await openPolicyCheckedTcpSocket(
      input.request.host,
      input.request.port,
      input.connectTcp,
      input.resolver
    );
  } catch {
    return { status: "rejected", stage: "destination_open", code: "tcp_socket_open_failed" };
  }

  if (!opened.allowed) {
    return {
      status: "rejected",
      stage: "destination_policy",
      code: opened.decision.reason
    };
  }

  const tcpSocket = adaptSocket(opened.socket);
  const factory = input.createBridge ?? createPreparedWebSocketTcpBridge;
  let bridge: PreparedWebSocketTcpBridge;
  try {
    bridge = factory(input.webSocket, tcpSocket, relayIdentity(input.admission));
  } catch {
    tcpSocket.close();
    return { status: "rejected", stage: "bridge_prepare", code: "bridge_preparation_failed" };
  }

  let admission: RelayAdmissionStartResult;
  try {
    admission = await admitAndStartRelay(
      input.coordinator,
      input.quotaLedger,
      bridge,
      input.admission,
      input.now
    );
  } catch {
    closeBridge(bridge);
    return {
      status: "uncertain",
      stage: "admission_or_start",
      code: "orchestration_result_unknown",
      bridge
    };
  }

  if (admission.status !== "started") {
    closeBridge(bridge);
    return {
      status: admission.status,
      stage: admission.stage,
      code: admission.code,
      bridge
    };
  }

  return {
    status: "started",
    destination: {
      canonicalHost: opened.destination.canonicalHost,
      port: opened.destination.port
    },
    admission,
    bridge
  };
}
