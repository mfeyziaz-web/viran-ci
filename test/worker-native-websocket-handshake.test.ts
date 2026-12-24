import { describe, expect, it, vi } from "vitest";
import { exports } from "cloudflare:workers";
import {
  handlePrototypeWebSocketHandshake
} from "../src/providers/worker-native/websocket-handshake";

class FakeServerSocket extends EventTarget {
  accepted = false;
  closeCalls: Array<{ code: number | undefined; reason: string | undefined }> = [];

  accept(): void {
    this.accepted = true;
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.dispatchEvent(new Event("close"));
  }
}

function websocketRequest(
  overrides: Record<string, string> = {}
): Request {
  return new Request("https://viran.test/__prototype__/websocket", {
    method: "GET",
    headers: {
      upgrade: "websocket",
      connection: "keep-alive, Upgrade",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      ...overrides
    }
  });
}

function fakeSocketPair() {
  const nativePair = new WebSocketPair();
  const server = new FakeServerSocket();

  return {
    client: nativePair[0],
    server
  };
}

function runWithFakePair(request = websocketRequest()) {
  const pair = fakeSocketPair();
  const response = handlePrototypeWebSocketHandshake(request, () => pair);
  return { pair, response };
}

describe("isolated WebSocket handshake prototype", () => {
  it("rejects non-GET methods", () => {
    const response = handlePrototypeWebSocketHandshake(
      new Request("https://viran.test/__prototype__/websocket", {
        method: "POST"
      })
    );

    expect(response.status).toBe(405);
  });

  it("rejects requests without an Upgrade header", () => {
    const response = handlePrototypeWebSocketHandshake(
      new Request("https://viran.test/__prototype__/websocket")
    );

    expect(response.status).toBe(426);
  });

  it("rejects an invalid Upgrade value", () => {
    const response = handlePrototypeWebSocketHandshake(
      websocketRequest({ upgrade: "h2c" })
    );

    expect(response.status).toBe(426);
  });

  it("rejects a Connection header without the Upgrade token", () => {
    const response = handlePrototypeWebSocketHandshake(
      websocketRequest({ connection: "keep-alive" })
    );

    expect(response.status).toBe(400);
  });

  it("accepts the Upgrade token among comma-separated Connection tokens", () => {
    const response = handlePrototypeWebSocketHandshake(websocketRequest());

    expect(response.status).toBe(101);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects unsupported WebSocket versions", () => {
    const response = handlePrototypeWebSocketHandshake(
      websocketRequest({ "sec-websocket-version": "12" })
    );

    expect(response.status).toBe(400);
  });

  it("rejects a missing WebSocket key", () => {
    const headers = new Headers(websocketRequest().headers);
    headers.delete("sec-websocket-key");
    const response = handlePrototypeWebSocketHandshake(
      new Request("https://viran.test/__prototype__/websocket", {
        headers
      })
    );

    expect(response.status).toBe(400);
  });

  it("rejects an empty WebSocket key", () => {
    const response = handlePrototypeWebSocketHandshake(
      websocketRequest({ "sec-websocket-key": "   " })
    );

    expect(response.status).toBe(400);
  });

  it("rejects a malformed WebSocket key", () => {
    const response = handlePrototypeWebSocketHandshake(
      websocketRequest({ "sec-websocket-key": "not-base64" })
    );

    expect(response.status).toBe(400);
  });

  it("rejects a WebSocket key with invalid Base64 padding", () => {
    const response = handlePrototypeWebSocketHandshake(
      websocketRequest({ "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ=A" })
    );

    expect(response.status).toBe(400);
  });

  it("rejects ambiguous duplicate Upgrade values", () => {
    const request = websocketRequest();
    const headers = new Headers(request.headers);
    headers.append("upgrade", "h2c");
    const response = handlePrototypeWebSocketHandshake(
      new Request(request.url, { headers })
    );

    expect(response.status).toBe(426);
  });

  it("returns no-store and nosniff headers on rejected requests", () => {
    const response = handlePrototypeWebSocketHandshake(
      new Request("https://viran.test/__prototype__/websocket")
    );

    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("closes on a text message and removes lifecycle listeners", () => {
    const { pair, response } = runWithFakePair();
    const removeListener = vi.spyOn(pair.server, "removeEventListener");

    expect(response.status).toBe(101);
    expect(pair.server.accepted).toBe(true);

    pair.server.dispatchEvent(new MessageEvent("message", { data: "hello" }));

    expect(pair.server.closeCalls).toEqual([
      { code: 1008, reason: "relay_not_implemented" }
    ]);
    expect(removeListener).toHaveBeenCalledWith("message", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("close", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("closes on a binary message without interpreting its payload", () => {
    const { pair } = runWithFakePair();

    pair.server.dispatchEvent(
      new MessageEvent("message", { data: new Uint8Array([1, 2, 3]).buffer })
    );

    expect(pair.server.closeCalls).toEqual([
      { code: 1008, reason: "relay_not_implemented" }
    ]);
  });

  it("cleans up when the client disconnects", () => {
    const { pair } = runWithFakePair();
    const removeListener = vi.spyOn(pair.server, "removeEventListener");

    pair.server.dispatchEvent(new Event("close"));

    expect(pair.server.closeCalls).toHaveLength(0);
    expect(removeListener).toHaveBeenCalledWith("message", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("close", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("cleans up on a server error without attempting a second close", () => {
    const { pair } = runWithFakePair();
    const removeListener = vi.spyOn(pair.server, "removeEventListener");

    pair.server.dispatchEvent(new Event("error"));

    expect(pair.server.closeCalls).toHaveLength(0);
    expect(removeListener).toHaveBeenCalledWith("message", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("close", expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith("error", expect.any(Function));
  });

  it("does not expose the prototype as a Worker route", async () => {
    const response = await exports.default.fetch(
      new Request("https://viran.test/__prototype__/websocket")
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "not_found" });
  });

  it("preserves the existing health route", async () => {
    const response = await exports.default.fetch(
      new Request("https://viran.test/health")
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "ok",
      service: "viran"
    });
  });
});
