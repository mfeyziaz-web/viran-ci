/**
 * Isolated WebSocket upgrade primitive for the TCP Data Plane prototype.
 *
 * This module only performs the Worker-side WebSocket handshake. It does not
 * authenticate a customer, parse VLESS, open a TCP socket, relay bytes, or
 * expose an HTTP route. Keep it unwired from src/index.ts until the complete
 * authentication and destination-policy path is ready.
 */
export type WebSocketUpgradeResult =
  | {
      accepted: true;
      response: Response;
      server: WebSocket;
    }
  | {
      accepted: false;
      response: Response;
    };

function errorResponse(
  message: string,
  status: 405 | 426,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(message, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders
    }
  });
}

/**
 * Accepts a GET request carrying Upgrade: websocket.
 *
 * The server socket uses allowHalfOpen so a future relay can coordinate the
 * downstream close with its upstream TCP socket. No message handlers are
 * installed here; the caller must attach handlers before using the socket.
 */
export function acceptWebSocketUpgrade(
  request: Request
): WebSocketUpgradeResult {
  if (request.method !== "GET") {
    return {
      accepted: false,
      response: errorResponse("method_not_allowed", 405, { allow: "GET" })
    };
  }

  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return {
      accepted: false,
      response: errorResponse("websocket_upgrade_required", 426, {
        upgrade: "websocket"
      })
    };
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept({ allowHalfOpen: true });

  return {
    accepted: true,
    response: new Response(null, {
      status: 101,
      webSocket: client
    }),
    server
  };
}
