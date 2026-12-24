import { describe, expect, it } from "vitest";
import { acceptWebSocketUpgrade } from "../src/providers/worker-native/websocket-upgrade";

describe("Worker-native WebSocket upgrade primitive", () => {
  it("accepts a GET WebSocket upgrade in the Workers runtime", () => {
    const request = new Request("https://viran.test/__prototype__/websocket", {
      method: "GET",
      headers: { Upgrade: "websocket" }
    });

    const result = acceptWebSocketUpgrade(request);
    expect(result.accepted).toBe(true);
    if (!result.accepted) return;

    expect(result.response.status).toBe(101);
    expect(result.response.webSocket).toBeDefined();
    expect(result.server.readyState).toBe(WebSocket.OPEN);

    result.server.close(1000, "test complete");
  });

  it("rejects non-GET methods before creating a WebSocket pair", () => {
    const request = new Request("https://viran.test/__prototype__/websocket", {
      method: "POST",
      headers: { Upgrade: "websocket" }
    });

    const result = acceptWebSocketUpgrade(request);
    expect(result.accepted).toBe(false);
    if (result.accepted) return;

    expect(result.response.status).toBe(405);
    expect(result.response.headers.get("allow")).toBe("GET");
  });

  it("rejects requests without the WebSocket Upgrade header", () => {
    const request = new Request("https://viran.test/__prototype__/websocket", {
      method: "GET"
    });

    const result = acceptWebSocketUpgrade(request);
    expect(result.accepted).toBe(false);
    if (result.accepted) return;

    expect(result.response.status).toBe(426);
    expect(result.response.headers.get("upgrade")).toBe("websocket");
  });
});
