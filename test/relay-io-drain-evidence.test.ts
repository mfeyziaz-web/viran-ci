import { describe, expect, it } from "vitest";
import {
  createPreparedWebSocketTcpBridge,
  type RelayConnectionIdentity,
  type VerifiedRelayByteGrant
} from "../src/providers/worker-native/prepared-websocket-tcp-bridge";
import type {
  RelayWebSocket,
  TcpRelaySocket
} from "../src/providers/worker-native/websocket-tcp-bridge";

class FakeWebSocket extends EventTarget implements RelayWebSocket {
  readyState = 1;
  bufferedAmount = 0;
  binaryType = "";
  sent: Uint8Array[] = [];

  send(data: ArrayBuffer): void {
    const bytes = new Uint8Array(data.slice(0));
    this.sent.push(bytes);
    // Model an implementation buffer that remains queued: this fake has no
    // network peer and deliberately never decrements bufferedAmount.
    this.bufferedAmount += bytes.byteLength;
  }

  close(): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

const identity: RelayConnectionIdentity = {
  sessionId: "session-io-drain",
  subscriptionId: "subscription-io-drain",
  fencingToken: 3,
  assignmentId: "assignment-io-drain",
  workerId: "worker-io-drain",
  sourceInstanceId: "instance-io-drain",
  measurementEpoch: "epoch-io-drain",
  connectionId: "connection-io-drain"
};

function grant(): VerifiedRelayByteGrant {
  return {
    ...identity,
    grantId: "grant-io-drain",
    grantSequence: 1,
    limitBytes: 1024,
    expiresAtMs: Date.now() + 60_000
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("condition_not_reached_before_timeout");
}

describe("Relay terminal I/O drain evidence gaps", () => {
  it("resolves terminal result while reader cancellation and writer abort remain pending", async () => {
    const cancelGate = deferred();
    const abortGate = deferred();
    let cancelStarted = false;
    let abortStarted = false;
    let readableController!: ReadableStreamDefaultController<Uint8Array>;

    const tcp: TcpRelaySocket = {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          readableController = controller;
        },
        cancel() {
          cancelStarted = true;
          return cancelGate.promise;
        }
      }),
      writable: new WritableStream<Uint8Array>({
        abort() {
          abortStarted = true;
          return abortGate.promise;
        }
      }),
      close() {
        try {
          readableController.close();
        } catch {
          // Cancellation/close may already have completed.
        }
      }
    };
    const ws = new FakeWebSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp, identity);
    expect(bridge.start(grant()).started).toBe(true);

    bridge.close();
    const terminal = await bridge.done;

    expect(terminal.reason).toBe("local_close");
    expect(cancelStarted).toBe(true);
    expect(abortStarted).toBe(true);

    // The bridge's terminal promise currently waits for the two pumps, not
    // for these independently pending stream cancellation/abort promises.
    cancelGate.resolve();
    abortGate.resolve();
  });

  it("can finalize while the WebSocket implementation buffer remains non-empty", async () => {
    let readableController!: ReadableStreamDefaultController<Uint8Array>;
    const tcp: TcpRelaySocket = {
      readable: new ReadableStream<Uint8Array>({
        start(controller) {
          readableController = controller;
        }
      }),
      writable: new WritableStream<Uint8Array>(),
      close() {
        try {
          readableController.close();
        } catch {
          // Already closed or cancelled.
        }
      }
    };
    const ws = new FakeWebSocket();
    const bridge = createPreparedWebSocketTcpBridge(ws, tcp, identity);
    expect(bridge.start(grant()).started).toBe(true);

    readableController.enqueue(new Uint8Array([1, 2, 3, 4]));
    await waitFor(() => ws.sent.length === 1);
    expect(ws.bufferedAmount).toBe(4);

    bridge.close();
    const terminal = await bridge.done;

    expect(terminal.reason).toBe("local_close");
    expect(terminal.bytesDown).toBe(4);
    // A terminal result is available although the fake network buffer has
    // not drained. This is not a claim that the real peer received the data.
    expect(ws.bufferedAmount).toBe(4);
  });
});
