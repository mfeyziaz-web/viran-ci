import { BoundedByteQueue } from "./bounded-byte-queue";
import {
  SharedRelayByteBudget,
  type RelayByteDirection
} from "./shared-relay-byte-budget";
import type {
  RelayWebSocket,
  TcpRelaySocket,
  WebSocketTcpBridgeOptions
} from "./websocket-tcp-bridge";

export interface RelayConnectionIdentity {
  sessionId: string;
  subscriptionId: string;
  fencingToken: number;
  assignmentId: string;
  workerId: string;
  sourceInstanceId: string;
  measurementEpoch: string;
  connectionId: string;
}

export interface VerifiedRelayByteGrant extends RelayConnectionIdentity {
  grantId: string;
  grantSequence: number;
  limitBytes: number;
  expiresAtMs: number;
}

export type PreparedRelayTerminalReason =
  | "local_close"
  | "websocket_closed_before_start"
  | "websocket_closed"
  | "websocket_clean_peer_close"
  | "websocket_abnormal_close"
  | "websocket_error"
  | "tcp_eof"
  | "quota_exhausted"
  | "grant_expired"
  | "prestart_overflow"
  | "backpressure"
  | "transport_error";

export interface RelayWebSocketCloseEvidence {
  connectionId: string;
  fencingToken: number;
  classification: "clean_peer_close" | "abnormal_peer_close";
  code: number;
  wasClean: boolean;
  reason: string;
  observedAtMs: number;
}

export interface PreparedRelayTerminalResult {
  reason: PreparedRelayTerminalReason;
  started: boolean;
  uncertain: boolean;
  grantId: string | null;
  closeEvidence: RelayWebSocketCloseEvidence | null;
  bytesUp: number;
  bytesDown: number;
  totalBytes: number;
}

export type RelayStartResult =
  | { started: true; grantId: string }
  | {
      started: false;
      reason:
        | "bridge_stopped"
        | "grant_invalid"
        | "grant_expired"
        | "grant_identity_mismatch"
        | "grant_already_bound";
    };

export interface PreparedWebSocketTcpBridge {
  readonly state: "prepared" | "running" | "stopped";
  readonly done: Promise<PreparedRelayTerminalResult>;
  start(grant: VerifiedRelayByteGrant): RelayStartResult;
  close(): void;
}

const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024;
const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024;
const DEFAULT_MAX_QUEUED_CHUNKS = 64;
const DEFAULT_MAX_WEBSOCKET_BUFFERED_BYTES = 1024 * 1024;

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name}_must_be_a_positive_safe_integer`);
  }
  return value;
}

function grantIdentityMatches(
  grant: VerifiedRelayByteGrant,
  identity: RelayConnectionIdentity
): boolean {
  return grant.sessionId === identity.sessionId &&
    grant.subscriptionId === identity.subscriptionId &&
    grant.fencingToken === identity.fencingToken &&
    grant.assignmentId === identity.assignmentId &&
    grant.workerId === identity.workerId &&
    grant.sourceInstanceId === identity.sourceInstanceId &&
    grant.measurementEpoch === identity.measurementEpoch &&
    grant.connectionId === identity.connectionId;
}

function grantFingerprint(grant: VerifiedRelayByteGrant): string {
  // A fixed JSON tuple avoids delimiter-collision ambiguity in identity fields.
  return JSON.stringify([
    grant.grantId,
    grant.grantSequence,
    grant.sessionId,
    grant.subscriptionId,
    grant.fencingToken,
    grant.assignmentId,
    grant.workerId,
    grant.sourceInstanceId,
    grant.measurementEpoch,
    grant.connectionId,
    grant.limitBytes,
    grant.expiresAtMs
  ]);
}

/**
 * Prepares bounded transport listeners without forwarding or reading payload.
 * A caller may start it only with the exact grant snapshot returned by its
 * trusted admission/readback layer. This module has no Coordinator or Ledger
 * authority and never releases a connection slot.
 */
export function createPreparedWebSocketTcpBridge(
  webSocket: RelayWebSocket,
  tcpSocket: TcpRelaySocket,
  identity: RelayConnectionIdentity,
  options: WebSocketTcpBridgeOptions = {}
): PreparedWebSocketTcpBridge {
  const maxMessageBytes = positiveSafeInteger(
    options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
    "maxMessageBytes"
  );
  const maxQueuedBytes = positiveSafeInteger(
    options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES,
    "maxQueuedBytes"
  );
  const maxQueuedChunks = positiveSafeInteger(
    options.maxQueuedChunks ?? DEFAULT_MAX_QUEUED_CHUNKS,
    "maxQueuedChunks"
  );
  const maxWebSocketBufferedBytes = positiveSafeInteger(
    options.maxWebSocketBufferedBytes ?? DEFAULT_MAX_WEBSOCKET_BUFFERED_BYTES,
    "maxWebSocketBufferedBytes"
  );

  if (maxMessageBytes > maxQueuedBytes) {
    throw new RangeError("maxMessageBytes_must_not_exceed_maxQueuedBytes");
  }

  const queue = new BoundedByteQueue({
    maxBytes: maxQueuedBytes,
    maxChunks: maxQueuedChunks
  });
  // Locking is safe during prepare; neither stream is read or written until start.
  const reader = tcpSocket.readable.getReader();
  const writer = tcpSocket.writable.getWriter();
  let currentState: "prepared" | "running" | "stopped" = "prepared";
  let budget: SharedRelayByteBudget | null = null;
  let activeGrant: VerifiedRelayByteGrant | null = null;
  let activeGrantFingerprint: string | null = null;
  let terminalReason: PreparedRelayTerminalReason = "local_close";
  let terminalUncertain = false;
  let closeEvidence: RelayWebSocketCloseEvidence | null = null;
  let pumps: Promise<void>[] = [];
  let finalizing = false;
  let resolveDone!: (result: PreparedRelayTerminalResult) => void;

  const done = new Promise<PreparedRelayTerminalResult>(resolve => {
    resolveDone = resolve;
  });

  const finish = () => {
    if (finalizing) return;
    finalizing = true;
    webSocket.removeEventListener("message", onMessage);
    webSocket.removeEventListener("close", onClose);
    webSocket.removeEventListener("error", onError);
    try {
      reader.releaseLock();
    } catch {
      // Cancellation may already have released the reader.
    }
    try {
      writer.releaseLock();
    } catch {
      // Abort may already have released the writer.
    }
    const snapshot = budget?.snapshot();
    resolveDone({
      reason: terminalReason,
      started: activeGrant !== null,
      uncertain: terminalUncertain,
      grantId: activeGrant?.grantId ?? null,
      closeEvidence,
      bytesUp: snapshot?.bytesUp ?? 0,
      bytesDown: snapshot?.bytesDown ?? 0,
      totalBytes: snapshot?.totalBytes ?? 0
    });
  };

  const terminate = (
    reason: PreparedRelayTerminalReason,
    code = 1000,
    closeWebSocket = true,
    uncertain = false
  ) => {
    if (currentState === "stopped") return;
    currentState = "stopped";
    terminalReason = reason;
    terminalUncertain = uncertain;
    budget?.stop();
    const failure = new Error(reason);
    queue.fail(failure);
    void reader.cancel(failure).catch(() => undefined);
    void writer.abort(failure).catch(() => undefined);
    try {
      tcpSocket.close();
    } catch {
      // The transport may already be closed.
    }
    if (closeWebSocket && webSocket.readyState === 1) {
      try {
        webSocket.close(code, reason.slice(0, 100));
      } catch {
        // A concurrent close is terminal already.
      }
    }
    void Promise.allSettled(pumps).then(finish);
  };

  const onMessage = (event: Event) => {
    if (currentState === "stopped") return;
    const data = (event as MessageEvent<unknown>).data;
    let chunk: Uint8Array | null = null;
    if (data instanceof ArrayBuffer) chunk = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) {
      chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (!chunk) {
      terminate("transport_error", 1003, true, currentState === "running");
      return;
    }
    if (chunk.byteLength > maxMessageBytes || !queue.push(chunk)) {
      terminate(
        currentState === "prepared" ? "prestart_overflow" : "backpressure",
        chunk.byteLength > maxMessageBytes ? 1009 : 1013,
        true
      );
    }
  };

  const onClose = (event: Event) => {
    // Only an observed peer close event can provide close evidence. A local
    // close is initiated after state becomes stopped and is therefore ignored.
    if (currentState === "stopped") return;
    const closeEvent = event as CloseEvent;
    const code = Number.isInteger(closeEvent.code) ? closeEvent.code : 0;
    const wasClean = closeEvent.wasClean === true;
    // Keep the accepted close condition deliberately strict. A clean flag
    // paired with an absent/non-normal code is not sufficient to release a slot.
    const cleanPeerClose = wasClean && code === 1000;
    closeEvidence = {
      connectionId: identity.connectionId,
      fencingToken: identity.fencingToken,
      classification: cleanPeerClose ? "clean_peer_close" : "abnormal_peer_close",
      code,
      wasClean,
      reason: typeof closeEvent.reason === "string" ? closeEvent.reason : "",
      observedAtMs: Date.now()
    };
    if (currentState === "prepared") {
      terminate(
        cleanPeerClose ? "websocket_closed_before_start" : "websocket_abnormal_close",
        1000,
        false,
        !cleanPeerClose
      );
      return;
    }
    terminate(
      cleanPeerClose ? "websocket_clean_peer_close" : "websocket_abnormal_close",
      1000,
      false,
      !cleanPeerClose
    );
  };
  const onError = () => terminate("websocket_error", 1011, true, currentState === "running");

  webSocket.binaryType = "arraybuffer";
  webSocket.addEventListener("message", onMessage);
  webSocket.addEventListener("close", onClose);
  webSocket.addEventListener("error", onError);

  const relayChunk = async (
    direction: RelayByteDirection,
    chunk: Uint8Array,
    forward: (accepted: Uint8Array) => Promise<void>
  ): Promise<boolean> => {
    if (currentState !== "running" || !budget || !activeGrant) return false;
    if (Date.now() >= activeGrant.expiresAtMs) {
      terminate("grant_expired");
      return false;
    }
    const reservation = budget.reserve(direction, chunk.byteLength);
    if (reservation.acceptedBytes === 0) {
      terminate("quota_exhausted");
      return false;
    }
    const accepted = chunk.subarray(0, reservation.acceptedBytes);
    try {
      await forward(accepted);
    } catch {
      // A rejected write/send can have an ambiguous transport outcome.
      terminate("transport_error", 1011, true, true);
      return false;
    }
    if (reservation.exhausted) {
      terminate("quota_exhausted");
      return false;
    }
    return true;
  };

  const writerPump = async () => {
    try {
      while (currentState === "running") {
        const next = await queue.read();
        if (next.done) return;
        const keepGoing = await relayChunk("up", next.value, async accepted => {
          await writer.write(accepted);
        });
        if (!keepGoing) return;
      }
    } catch {
      if (currentState !== "stopped") terminate("transport_error", 1011, true, true);
    }
  };

  const readerPump = async () => {
    try {
      while (currentState === "running") {
        const next = await reader.read();
        if (next.done) {
          // TCP EOF is a half-close/transport observation, not peer WebSocket
          // close evidence; keep the lifecycle uncertain for Coordinator release.
          terminate("tcp_eof", 1000, true, true);
          return;
        }
        const chunk = next.value;
        for (let offset = 0; offset < chunk.byteLength; offset += maxMessageBytes) {
          const part = chunk.subarray(offset, Math.min(offset + maxMessageBytes, chunk.byteLength));
          const keepGoing = await relayChunk("down", part, async accepted => {
            if (
              webSocket.readyState !== 1 ||
              webSocket.bufferedAmount + accepted.byteLength > maxWebSocketBufferedBytes
            ) {
              throw new Error("websocket_backpressure_limit");
            }
            webSocket.send(accepted.slice().buffer as ArrayBuffer);
          });
          if (!keepGoing) return;
        }
      }
    } catch {
      if (currentState !== "stopped") terminate("transport_error", 1011, true, true);
    }
  };

  return {
    get state() {
      return currentState;
    },
    done,
    start(grant: VerifiedRelayByteGrant): RelayStartResult {
      if (currentState === "stopped") return { started: false, reason: "bridge_stopped" };
      if (
        !grant ||
        typeof grant.grantId !== "string" ||
        grant.grantId.length < 1 ||
        !Number.isSafeInteger(grant.grantSequence) ||
        grant.grantSequence <= 0 ||
        !Number.isSafeInteger(grant.limitBytes) ||
        grant.limitBytes <= 0 ||
        !Number.isSafeInteger(grant.expiresAtMs) ||
        grant.expiresAtMs <= 0
      ) {
        return { started: false, reason: "grant_invalid" };
      }
      if (!grantIdentityMatches(grant, identity)) {
        return { started: false, reason: "grant_identity_mismatch" };
      }
      if (Date.now() >= grant.expiresAtMs) {
        return { started: false, reason: "grant_expired" };
      }
      const fingerprint = grantFingerprint(grant);
      if (currentState === "running") {
        return activeGrantFingerprint === fingerprint
          ? { started: true, grantId: grant.grantId }
          : { started: false, reason: "grant_already_bound" };
      }

      try {
        budget = new SharedRelayByteBudget({
          grantId: grant.grantId,
          sessionId: grant.sessionId,
          subscriptionId: grant.subscriptionId,
          fencingToken: grant.fencingToken,
          assignmentId: grant.assignmentId,
          workerId: grant.workerId,
          sourceInstanceId: grant.sourceInstanceId,
          measurementEpoch: grant.measurementEpoch,
          connectionId: grant.connectionId,
          limitBytes: grant.limitBytes
        });
      } catch {
        return { started: false, reason: "grant_invalid" };
      }

      activeGrant = { ...grant };
      activeGrantFingerprint = fingerprint;
      currentState = "running";
      pumps = [writerPump(), readerPump()];
      return { started: true, grantId: grant.grantId };
    },
    close() {
      terminate("local_close");
    }
  };
}
