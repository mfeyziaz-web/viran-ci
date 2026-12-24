import { BoundedByteQueue } from "./bounded-byte-queue";

export interface TcpRelaySocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
}

export interface RelayWebSocket extends EventTarget {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  send(data: ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketTcpBridgeOptions {
  /** Maximum accepted size of one binary WebSocket message. */
  maxMessageBytes?: number;
  /** Maximum bytes buffered from WebSocket while TCP applies backpressure. */
  maxQueuedBytes?: number;
  /** Maximum queued message count, independently bounding object overhead. */
  maxQueuedChunks?: number;
  /** Stop the relay before WebSocket's implementation buffer exceeds this. */
  maxWebSocketBufferedBytes?: number;
}

export interface WebSocketTcpBridge {
  /** Resolves after both relay pumps have stopped. */
  done: Promise<void>;
  /** Immediately terminates both sides and discards unforwarded buffered data. */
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

function toBinaryChunk(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/**
 * Joins an already-authenticated WebSocket to an already-authorized TCP
 * socket. It deliberately performs no handshake, authentication, VLESS
 * parsing, destination resolution, or socket creation.
 *
 * The WebSocket API has no awaitable send/backpressure contract. Therefore
 * this bridge uses a bounded queue for WebSocket -> TCP and a strict
 * bufferedAmount ceiling for TCP -> WebSocket. On overflow or any terminal
 * event it fails closed and terminates both transports.
 */
export function createWebSocketTcpBridge(
  webSocket: RelayWebSocket,
  tcpSocket: TcpRelaySocket,
  options: WebSocketTcpBridgeOptions = {}
): WebSocketTcpBridge {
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
  const reader = tcpSocket.readable.getReader();
  const writer = tcpSocket.writable.getWriter();
  let stopped = false;

  const terminate = (code: number, reason: string, closeWebSocket = true) => {
    if (stopped) return;
    stopped = true;
    const failure = new Error(reason);
    queue.fail(failure);

    void reader.cancel(failure).catch(() => undefined);
    void writer.abort(failure).catch(() => undefined);
    try {
      tcpSocket.close();
    } catch {
      // The socket may already have been closed by the runtime.
    }

    if (closeWebSocket && webSocket.readyState === 1) {
      try {
        webSocket.close(code, reason.slice(0, 100));
      } catch {
        // A concurrent WebSocket close is terminal already.
      }
    }
  };

  const onMessage = (event: Event) => {
    if (stopped) return;
    const data = (event as MessageEvent<unknown>).data;
    const chunk = toBinaryChunk(data);
    if (!chunk) {
      terminate(1003, "binary_messages_only");
      return;
    }
    if (chunk.byteLength > maxMessageBytes) {
      terminate(1009, "websocket_message_too_large");
      return;
    }
    if (!queue.push(chunk)) {
      terminate(1013, "relay_backpressure_limit");
    }
  };

  const onClose = () => terminate(1000, "websocket_closed", false);
  const onError = () => terminate(1011, "websocket_error");

  webSocket.binaryType = "arraybuffer";
  webSocket.addEventListener("message", onMessage);
  webSocket.addEventListener("close", onClose);
  webSocket.addEventListener("error", onError);

  const writerPump = async () => {
    try {
      while (!stopped) {
        const next = await queue.read();
        if (next.done) return;
        await writer.write(next.value);
      }
    } catch {
      if (!stopped) terminate(1011, "tcp_write_failed");
    }
  };

  const readerPump = async () => {
    try {
      while (!stopped) {
        const next = await reader.read();
        if (next.done) {
          terminate(1000, "tcp_readable_closed");
          return;
        }

        const chunk = next.value;
        for (let offset = 0; offset < chunk.byteLength; offset += maxMessageBytes) {
          const part = chunk.subarray(
            offset,
            Math.min(offset + maxMessageBytes, chunk.byteLength)
          );
          if (
            webSocket.readyState !== 1 ||
            webSocket.bufferedAmount + part.byteLength > maxWebSocketBufferedBytes
          ) {
            terminate(1013, "websocket_send_backpressure_limit");
            return;
          }
          // Copy the view so the sent ArrayBuffer contains only this message.
          webSocket.send(part.slice().buffer as ArrayBuffer);
        }
      }
    } catch {
      if (!stopped) terminate(1011, "tcp_read_failed");
    }
  };

  const done = Promise.all([writerPump(), readerPump()])
    .then(() => undefined)
    .finally(() => {
      webSocket.removeEventListener("message", onMessage);
      webSocket.removeEventListener("close", onClose);
      webSocket.removeEventListener("error", onError);
      try {
        reader.releaseLock();
      } catch {
        // A cancelled reader may already have released its lock.
      }
      try {
        writer.releaseLock();
      } catch {
        // An aborted writer may already have released its lock.
      }
    });

  return {
    done,
    close: () => terminate(1000, "relay_closed")
  };
}
