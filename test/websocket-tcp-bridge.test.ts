import { describe, expect, it } from "vitest";
import {
  createWebSocketTcpBridge,
  type RelayWebSocket,
  type TcpRelaySocket
} from "../src/providers/worker-native/websocket-tcp-bridge";

class FakeWebSocket extends EventTarget implements RelayWebSocket {
  readyState = 1;
  bufferedAmount = 0;
  binaryType = "";
  sent: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;

  send(data: ArrayBuffer): void {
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
        // The readable may already be closed or cancelled.
      }
    }
  };
  return {
    socket,
    writes,
    enqueue(chunk: number[]) {
      readableController.enqueue(new Uint8Array(chunk));
    },
    end() {
      readableController.close();
    },
    get closed() {
      return closed;
    }
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("condition_not_reached_before_timeout");
}

describe("createWebSocketTcpBridge", () => {
  it("forwards binary WebSocket messages to TCP in order", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createWebSocketTcpBridge(ws, tcp.socket);

    ws.message(new Uint8Array([1, 2]).buffer);
    ws.message(new Uint8Array([3]).buffer);
    await waitFor(() => tcp.writes.length === 2);

    expect(tcp.writes.map(chunk => Array.from(chunk))).toEqual([[1, 2], [3]]);
    expect(ws.binaryType).toBe("arraybuffer");
    bridge.close();
    await bridge.done;
  });

  it("forwards TCP data to WebSocket and splits oversized TCP chunks", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createWebSocketTcpBridge(ws, tcp.socket, {
      maxMessageBytes: 2,
      maxQueuedBytes: 8,
      maxQueuedChunks: 4
    });

    tcp.enqueue([1, 2, 3, 4, 5]);
    await waitFor(() => ws.sent.length === 3);

    expect(ws.sent.map(chunk => Array.from(chunk))).toEqual([[1, 2], [3, 4], [5]]);
    bridge.close();
    await bridge.done;
  });

  it("rejects text messages and closes both transports", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createWebSocketTcpBridge(ws, tcp.socket);

    ws.message("not-binary");
    await bridge.done;

    expect(ws.closed?.code).toBe(1003);
    expect(tcp.closed).toBe(true);
  });

  it("rejects a WebSocket message above the configured limit", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createWebSocketTcpBridge(ws, tcp.socket, {
      maxMessageBytes: 2,
      maxQueuedBytes: 4
    });

    ws.message(new Uint8Array([1, 2, 3]).buffer);
    await bridge.done;

    expect(ws.closed?.code).toBe(1009);
    expect(tcp.closed).toBe(true);
  });

  it("terminates when the bounded WebSocket-to-TCP queue overflows", async () => {
    const ws = new FakeWebSocket();
    let releaseWrite!: () => void;
    const tcp: TcpRelaySocket = {
      readable: new ReadableStream<Uint8Array>(),
      writable: new WritableStream<Uint8Array>({
        write() {
          return new Promise<void>(resolve => {
            releaseWrite = resolve;
          });
        }
      }),
      close() {
        // The bridge aborts the writer on termination.
      }
    };
    const bridge = createWebSocketTcpBridge(ws, tcp, {
      maxMessageBytes: 2,
      maxQueuedBytes: 2,
      maxQueuedChunks: 1
    });

    ws.message(new Uint8Array([1, 2]).buffer);
    await waitFor(() => releaseWrite !== undefined);
    ws.message(new Uint8Array([3, 4]).buffer);
    ws.message(new Uint8Array([5, 6]).buffer);
    await waitFor(() => ws.closed !== null);
    releaseWrite?.();
    await bridge.done;

    expect(ws.closed?.code).toBe(1013);
  });

  it("stops both transports when TCP readable ends", async () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();
    const bridge = createWebSocketTcpBridge(ws, tcp.socket);

    tcp.end();
    await bridge.done;

    expect(ws.closed?.code).toBe(1000);
    expect(tcp.closed).toBe(true);
  });

  it("enforces the WebSocket implementation-buffer ceiling", async () => {
    const ws = new FakeWebSocket();
    ws.bufferedAmount = 4;
    const tcp = createTcpSocket();
    const bridge = createWebSocketTcpBridge(ws, tcp.socket, {
      maxMessageBytes: 4,
      maxQueuedBytes: 8,
      maxWebSocketBufferedBytes: 6
    });

    tcp.enqueue([1, 2, 3]);
    await bridge.done;

    expect(ws.closed?.code).toBe(1013);
    expect(tcp.closed).toBe(true);
    expect(ws.sent).toHaveLength(0);
  });

  it("validates the configured message and queue limits", () => {
    const ws = new FakeWebSocket();
    const tcp = createTcpSocket();

    expect(() =>
      createWebSocketTcpBridge(ws, tcp.socket, {
        maxMessageBytes: 5,
        maxQueuedBytes: 4
      })
    ).toThrow("maxMessageBytes_must_not_exceed_maxQueuedBytes");
  });
});
