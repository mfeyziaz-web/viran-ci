import { describe, expect, it } from "vitest";
import {
  createPreparedWebSocketTcpBridge,
  type RelayConnectionIdentity,
  type VerifiedRelayByteGrant
} from "../src/providers/worker-native/prepared-websocket-tcp-bridge";
import type { RelayWebSocket, TcpRelaySocket } from "../src/providers/worker-native/websocket-tcp-bridge";

class FakeWebSocket extends EventTarget implements RelayWebSocket {
  readyState = 1;
  bufferedAmount = 0;
  binaryType = "";
  sent: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;
  throwOnSend = false;

  send(data: ArrayBuffer): void {
    if (this.throwOnSend) throw new Error("send_failed");
    this.sent.push(new Uint8Array(data.slice(0)));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.dispatchEvent(new Event("close"));
  }

  message(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  fail(): void {
    this.dispatchEvent(new Event("error"));
  }
}

function createTcpSocket() {
  let readableController!: ReadableStreamDefaultController<Uint8Array>;
  const writes: Uint8Array[] = [];
  let closed = false;
  const socket: TcpRelaySocket = {
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        readableController = controller;
      }
    }),
    writable: new WritableStream<Uint8Array>({
      write(chunk) {
        writes.push(chunk.slice());
      }
    }),
    close() {
      if (closed) return;
      closed = true;
      try {
        readableController.close();
      } catch {
        // Already closed or cancelled.
      }
    }
  };
  return {
    socket,
    writes,
    enqueue(bytes: number[]) {
      readableController.enqueue(new Uint8Array(bytes));
    },
    end() {
      readableController.close();
    },
    get closed() {
      return closed;
    }
  };
}

const identity: RelayConnectionIdentity = {
  sessionId: "session-1",
  assignmentId: "assignment-1",
  workerId: "worker-1",
  sourceInstanceId: "instance-1",
  measurementEpoch: "epoch-1",
  connectionId: "connection-1"
};

function grant(limitBytes = 10): VerifiedRelayByteGrant {
  return {
    ...identity,
    grantId: "grant-1",
    grantSequence: 1,
    limitBytes,
    expiresAtMs: Date.now() + 60_000
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("condition_not_reached_before_timeout");
}

describe("createPreparedWebSocketTcpBridge", () => {
  it("does not forward pre-start WebSocket data and forwards it once after start", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);

    ws.message(new Uint8Array([1, 2, 3]).buffer);
    await Promise.resolve();
    expect(tcp.writes).toHaveLength(0);
    expect(ws.sent).toHaveLength(0);
    expect(bridge.state).toBe("prepared");

    expect(bridge.start(grant()).started).toBe(true);
    await waitFor(() => tcp.writes.length === 1);
    expect(tcp.writes.map(chunk => Array.from(chunk))).toEqual([[1, 2, 3]]);
    bridge.close();
    const result = await bridge.done;
    expect(result.started).toBe(true);
    expect(result.reason).toBe("local_close");
  });

  it("does not send already-readable TCP data before start", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);

    tcp.enqueue([4, 5, 6]);
    await Promise.resolve();
    expect(ws.sent).toHaveLength(0);

    bridge.start(grant());
    await waitFor(() => ws.sent.length === 1);
    expect(Array.from(ws.sent[0])).toEqual([4, 5, 6]);
    bridge.close();
    await bridge.done;
  });

  it("requires a matching, unexpired grant and makes start idempotent", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    const wrongIdentity = { ...grant(), measurementEpoch: "old-epoch" };
    expect(bridge.start(wrongIdentity)).toEqual({
      started: false,
      reason: "grant_identity_mismatch"
    });

    const valid = grant();
    expect(bridge.start(valid)).toEqual({ started: true, grantId: "grant-1" });
    expect(bridge.start({ ...valid })).toEqual({ started: true, grantId: "grant-1" });
    expect(bridge.start({ ...valid, grantId: "other-grant" })).toEqual({
      started: false,
      reason: "grant_already_bound"
    });
    bridge.close();
    await bridge.done;
  });

  it("uses one combined upload and download grant and never forwards beyond it", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    bridge.start(grant(5));

    ws.message(new Uint8Array([1, 2, 3]).buffer);
    await waitFor(() => tcp.writes.length === 1);
    tcp.enqueue([4, 5, 6, 7]);

    const result = await bridge.done;
    expect(tcp.writes.map(chunk => Array.from(chunk))).toEqual([[1, 2, 3]]);
    expect(ws.sent.map(chunk => Array.from(chunk))).toEqual([[4, 5]]);
    expect(result.reason).toBe("quota_exhausted");
    expect(result.bytesUp).toBe(3);
    expect(result.bytesDown).toBe(2);
    expect(result.totalBytes).toBe(5);
    expect(result.totalBytes).toBeLessThanOrEqual(5);
  });

  it("fails closed when the pre-start queue exceeds its byte or chunk bounds", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity, {
      maxMessageBytes: 2,
      maxQueuedBytes: 2,
      maxQueuedChunks: 1
    });

    ws.message(new Uint8Array([1, 2]).buffer);
    ws.message(new Uint8Array([3, 4]).buffer);
    const result = await bridge.done;
    expect(result.reason).toBe("prestart_overflow");
    expect(result.started).toBe(false);
    expect(tcp.writes).toHaveLength(0);
    expect(ws.sent).toHaveLength(0);
  });

  it("does not allow a stopped bridge to start", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    bridge.close();
    const result = await bridge.done;

    expect(result.started).toBe(false);
    expect(bridge.start(grant())).toEqual({
      started: false,
      reason: "bridge_stopped"
    });
  });

  it("marks a send failure uncertain without refunding the reserved bytes", async () => {
    const ws = new FakeWebSocket();
    ws.throwOnSend = true;
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    bridge.start(grant(8));
    tcp.enqueue([1, 2, 3]);

    const result = await bridge.done;
    expect(result.reason).toBe("transport_error");
    expect(result.uncertain).toBe(true);
    expect(result.bytesDown).toBe(3);
    expect(result.totalBytes).toBe(3);
    expect(ws.sent).toHaveLength(0);
  });
});


  it("reports a peer close before start without claiming Relay handoff", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);

    ws.close(1000, "peer_closed");
    const result = await bridge.done;

    expect(result.reason).toBe("websocket_closed_before_start");
    expect(result.started).toBe(false);
    expect(result.grantId).toBeNull();
    expect(tcp.writes).toHaveLength(0);
    expect(ws.sent).toHaveLength(0);
  });

  it("rejects payload arriving after the grant expires", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    const shortGrant = { ...grant(), expiresAtMs: Date.now() + 15 };

    expect(bridge.start(shortGrant).started).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 25));
    ws.message(new Uint8Array([1, 2, 3]).buffer);

    const result = await bridge.done;
    expect(result.reason).toBe("grant_expired");
    expect(result.totalBytes).toBe(0);
    expect(tcp.writes).toHaveLength(0);
  });

  it("reserves only the remaining upload prefix when a chunk exceeds quota", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    bridge.start(grant(2));

    ws.message(new Uint8Array([1, 2, 3, 4]).buffer);
    const result = await bridge.done;

    expect(result.reason).toBe("quota_exhausted");
    expect(result.bytesUp).toBe(2);
    expect(result.bytesDown).toBe(0);
    expect(result.totalBytes).toBe(2);
    expect(tcp.writes.map(chunk => Array.from(chunk))).toEqual([[1, 2]]);
  });

  it("never overspends when upload and download pumps race for the final bytes", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp.socket, identity);
    bridge.start(grant(5));

    ws.message(new Uint8Array([1, 2, 3, 4]).buffer);
    tcp.enqueue([5, 6, 7, 8]);

    const result = await bridge.done;
    const forwardedUp = tcp.writes.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const forwardedDown = ws.sent.reduce((sum, chunk) => sum + chunk.byteLength, 0);

    expect(result.reason).toBe("quota_exhausted");
    expect(forwardedUp + forwardedDown).toBe(5);
    expect(result.bytesUp + result.bytesDown).toBe(5);
    expect(result.totalBytes).toBe(5);
    expect(forwardedUp + forwardedDown).toBeLessThanOrEqual(5);
  });

  it("marks a TCP write failure uncertain and does not refund reserved upload bytes", async () => {
    const ws = new FakeWebSocket();
    let readableController!: ReadableStreamDefaultController<Uint8Array>;
    const socket: TcpRelaySocket = {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          readableController = controller;
        }
      }),
      writable: new WritableStream<Uint8Array>({
        write() {
          throw new Error("tcp_write_failed");
        }
      }),
      close() {
        try {
          readableController.close();
        } catch {
          // Already closed or cancelled.
        }
      }
    };
    const bridge = createPreparedWebSocketTcpBridge(ws, socket, identity);
    bridge.start(grant(8));
    ws.message(new Uint8Array([9, 8, 7]).buffer);

    const result = await bridge.done;
    expect(result.reason).toBe("transport_error");
    expect(result.uncertain).toBe(true);
    expect(result.bytesUp).toBe(3);
    expect(result.totalBytes).toBe(3);
  });
});
