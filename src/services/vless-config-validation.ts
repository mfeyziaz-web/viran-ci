import {
  parseVlessWebSocketEndpointMetadata
} from "./vless-endpoint-metadata";

const MAX_CONFIG_BYTES = 16 * 1024;
const ALLOWED_QUERY_KEYS = new Set(["security", "type", "path", "sni", "host"]);

function normalizeUuid(value: string): string | null {
  const compact = /^[a-fA-F0-9]{32}$/.test(value);
  const dashed =
    /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(value);
  if (!compact && !dashed) return null;
  return value.replace(/-/g, "").toLowerCase();
}

/**
 * Validates a stored VLESS URI against the currently provisioned Worker
 * endpoint. The JSON metadata must come from the trusted provisioning path;
 * parsing it here does not authenticate its writer or prove the route is live.
 */
export function isVlessConfigBoundToServiceUrl(
  configText: string,
  vlessUserId: string,
  serviceUrl: string,
  endpointMetadataJson: string | null
): boolean {
  if (typeof configText !== "string" ||
      configText.length === 0 ||
      new TextEncoder().encode(configText).byteLength > MAX_CONFIG_BYTES ||
      configText.trim() !== configText ||
      typeof endpointMetadataJson !== "string" ||
      endpointMetadataJson.length === 0) return false;

  let rawMetadata: unknown;
  try {
    rawMetadata = JSON.parse(endpointMetadataJson) as unknown;
  } catch {
    return false;
  }
  const metadata = parseVlessWebSocketEndpointMetadata(rawMetadata, serviceUrl);
  if (!metadata) return false;

  try {
    const config = new URL(configText);
    const configUserId = normalizeUuid(decodeURIComponent(config.username));
    const expectedUserId = normalizeUuid(vlessUserId);
    const entries = [...config.searchParams.entries()];
    const seen = new Set<string>();

    for (const [key] of entries) {
      if (!ALLOWED_QUERY_KEYS.has(key) || seen.has(key)) return false;
      seen.add(key);
    }

    if (config.protocol !== "vless:" ||
        config.password !== "" ||
        config.pathname !== "" ||
        config.hostname.toLowerCase() !== new URL(metadata.publicBaseUrl).hostname.toLowerCase() ||
        (config.port !== "" && config.port !== "443") ||
        configUserId === null ||
        configUserId !== expectedUserId ||
        config.searchParams.get("security") !== "tls" ||
        config.searchParams.get("type") !== "ws" ||
        config.searchParams.get("path") !== metadata.webSocketPath) return false;

    const sni = config.searchParams.get("sni");
    if (metadata.tlsServerName === undefined ? sni !== null : sni !== metadata.tlsServerName) {
      return false;
    }

    const host = config.searchParams.get("host");
    if (metadata.webSocketHost === undefined ? host !== null : host !== metadata.webSocketHost) {
      return false;
    }

    if (config.hash.length > 129 || /[\u0000-\u001f\u007f]/.test(config.hash)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}
