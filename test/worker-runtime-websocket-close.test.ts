import { describe, expect, it } from "vitest";

type CloseSnapshot = {
  code: number;
  wasClean: boolean;
  readyStateAtEvent: number;
};

function observeClose(socket: WebSocket): Promise<CloseSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("close", onClose);
      reject(new Error("websocket_close_event_timeout"));
    }, 2_000);
    const onClose = (event: Event) => {
      clearTimeout(timer);
      const closeEvent = event as CloseEvent;
      resolve({
        code: closeEvent.code,
        wasClean: closeEvent.wasClean,
        readyStateAtEvent: socket.readyState
      });
    };
    socket.addEventListener("close", onClose, { once: true });
  });
}

describe("Cloudflare Workers WebSocket close runtime semantics", () => {
  it("observes a peer-initiated clean close after the runtime completes the close handshake", async () => {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    client.accept();
    server.accept();

    const serverClosed = observeClose(server);
    client.close(1000, "peer-finished");

    await expect(serverClosed).resolves.toEqual({
      code: 1000,
      wasClean: true,
      readyStateAtEvent: WebSocket.CLOSED
    });
  });

  it("shows that a server-initiated close can also produce a clean close event", async () => {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    client.accept();
    server.accept();

    const clientClosed = observeClose(client);
    const serverClosed = observeClose(server);
    server.close(1000, "worker-stopped");

    await expect(clientClosed).resolves.toMatchObject({
      code: 1000,
      wasClean: true,
      readyStateAtEvent: WebSocket.CLOSED
    });
    await expect(serverClosed).resolves.toMatchObject({
      code: 1000,
      wasClean: true,
      readyStateAtEvent: WebSocket.CLOSED
    });
  });
});
