const HANDSHAKE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer"
};

interface HandshakeServerSocket extends EventTarget {
  accept(): void;
  close(code?: number, reason?: string): void;
}

interface HandshakeSocketPair {
  client: WebSocket;
  server: HandshakeServerSocket;
}

type HandshakeSocketPairFactory = () => HandshakeSocketPair;

function createNativeSocketPair(): HandshakeSocketPair {
  const pair = new WebSocketPair();
  return {
    client: pair[0],
    server: pair[1] as unknown as HandshakeServerSocket
  };
}

function errorResponse(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      ...HANDSHAKE_HEADERS,
      "content-type": "application/json; charset=utf-8"
    }
  });
}

function hasUpgradeToken(value: string | null): boolean {
  return value
    ?.split(",")
    .some((token) => token.trim().toLowerCase() === "upgrade") ?? false;
}

function isValidWebSocketKey(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{22}==$/.test(value)) {
    return false;
  }

  try {
    return atob(value).length === 16;
  } catch {
    return false;
  }
}

/**
 * Isolated handshake-only prototype.
 *
 * This handler is deliberately not routed from the production Worker entry.
 * It does not authenticate customers, parse VLESS, resolve destinations,
 * open sockets, relay traffic, or produce usage reports.
 *
 * The optional pair factory is a deterministic lifecycle-test seam. Production
 * callers omit it and use the native Workers WebSocketPair implementation.
 */
export function handlePrototypeWebSocketHandshake(
  request: Request,
  createPair: HandshakeSocketPairFactory = createNativeSocketPair
): Response {
  if (request.method !== "GET") {
    return errorResponse("method_not_allowed", 405);
  }

  const upgrade = request.headers.get("upgrade");
  if (upgrade?.trim().toLowerCase() !== "websocket") {
    return errorResponse("websocket_upgrade_required", 426);
  }

  if (!hasUpgradeToken(request.headers.get("connection"))) {
    return errorResponse("invalid_connection_header", 400);
  }

  if (request.headers.get("sec-websocket-version") !== "13") {
    return errorResponse("unsupported_websocket_version", 400);
  }

  const websocketKey = request.headers.get("sec-websocket-key");
  if (!websocketKey) {
    return errorResponse("missing_websocket_key", 400);
  }

  if (!isValidWebSocketKey(websocketKey)) {
    return errorResponse("invalid_websocket_key", 400);
  }

  const { client, server } = createPair();

  let closed = false;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    server.removeEventListener("message", onMessage);
    server.removeEventListener("close", cleanup);
    server.removeEventListener("error", cleanup);
  };

  const onMessage = (): void => {
    // No application protocol is enabled in the handshake-only phase.
    try {
      server.close(1008, "relay_not_implemented");
    } catch {
      // A concurrent peer close is an expected lifecycle race.
    }
  };

  server.accept();
  server.addEventListener("message", onMessage);
  server.addEventListener("close", cleanup);
  server.addEventListener("error", cleanup);

  return new Response(null, {
    status: 101,
    headers: HANDSHAKE_HEADERS,
    webSocket: client
  });
}
