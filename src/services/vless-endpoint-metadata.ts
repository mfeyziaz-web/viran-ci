/**
 * Versioned, provider-authenticated metadata for a VLESS over WebSocket/TLS
 * endpoint. This module validates metadata only; it does not provision or
 * assert that a corresponding Worker route is live.
 */

export interface VlessWebSocketEndpointMetadataV1 {
  schemaVersion: 1;
  protocol: "vless";
  transport: "ws";
  publicBaseUrl: string;
  webSocketPath: string;
  tlsServerName?: string;
  webSocketHost?: string;
  endpointRevision: string;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function isDnsName(value: string): boolean {
  if (value.length < 1 || value.length > 253 || value.endsWith(".")) return false;
  if (!value.split(".").every(label => DNS_LABEL.test(label))) return false;

  // URL's host parser canonicalizes non-standard IPv4 forms such as 127.1,
  // 0x7f000001, and integer notation. Reject both canonical IPs and inputs
  // that normalize to a different host; these overrides are DNS-only.
  try {
    const parsedHostname = new URL(`https://${value}`).hostname.toLowerCase();
    const labels = parsedHostname.split(".");
    const isIpv4Literal = labels.length === 4 &&
      labels.every(label => /^[0-9]{1,3}$/.test(label));
    return parsedHostname === value && !isIpv4Literal;
  } catch {
    return false;
  }
}

function isSafePath(value: string): boolean {
  if (!value.startsWith("/") || value.startsWith("//") ||
      value.includes("?") || value.includes("#") ||
      value.includes("\\") || /[\u0000-\u0020\u007f-\u009f]/.test(value)) return false;

  try {
    const decoded = decodeURIComponent(value);
    if (decoded.includes("\\") || decoded.includes("?") || decoded.includes("#") ||
        /[\u0000-\u0020\u007f-\u009f]/.test(decoded) || /%(?:25|2f|5c)/i.test(value)) return false;
    const segments = decoded.split("/");
    return !segments.some(segment => segment === "." || segment === "..");
  } catch {
    return false;
  }
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every(key => allowed.includes(key));
}

/**
 * Validates untrusted JSON read from a trusted provisioning record.
 * The caller must still establish who wrote that record and whether its
 * endpointRevision is the currently active revision for the Worker.
 */
export function parseVlessWebSocketEndpointMetadata(
  value: unknown,
  expectedServiceUrl: string
): VlessWebSocketEndpointMetadataV1 | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!exactKeys(record, [
    "schemaVersion", "protocol", "transport", "publicBaseUrl",
    "webSocketPath", "tlsServerName", "webSocketHost", "endpointRevision"
  ])) return null;

  if (record.schemaVersion !== 1 ||
      record.protocol !== "vless" ||
      record.transport !== "ws" ||
      typeof record.publicBaseUrl !== "string" ||
      typeof record.webSocketPath !== "string" ||
      typeof record.endpointRevision !== "string" ||
      !REVISION.test(record.endpointRevision) ||
      !isSafePath(record.webSocketPath)) return null;

  let base: URL;
  let expected: URL;
  try {
    base = new URL(record.publicBaseUrl);
    expected = new URL(expectedServiceUrl);
  } catch {
    return null;
  }

  if (base.protocol !== "https:" ||
      expected.protocol !== "https:" ||
      base.username !== "" || base.password !== "" ||
      expected.username !== "" || expected.password !== "" ||
      base.search !== "" || base.hash !== "" ||
      expected.search !== "" || expected.hash !== "" ||
      base.pathname !== "/" || expected.pathname !== "/" ||
      base.port !== "" && base.port !== "443" ||
      expected.port !== "" && expected.port !== "443" ||
      base.hostname.toLowerCase() !== expected.hostname.toLowerCase()) return null;

  const normalizedBase = `https://${base.hostname.toLowerCase()}`;
  if (record.publicBaseUrl !== normalizedBase &&
      record.publicBaseUrl !== normalizedBase + "/") return null;

  const result: VlessWebSocketEndpointMetadataV1 = {
    schemaVersion: 1,
    protocol: "vless",
    transport: "ws",
    publicBaseUrl: normalizedBase,
    webSocketPath: record.webSocketPath,
    endpointRevision: record.endpointRevision
  };

  if (record.tlsServerName !== undefined) {
    if (typeof record.tlsServerName !== "string" ||
        !isDnsName(record.tlsServerName.toLowerCase())) return null;
    result.tlsServerName = record.tlsServerName.toLowerCase();
  }

  if (record.webSocketHost !== undefined) {
    if (typeof record.webSocketHost !== "string" ||
        !isDnsName(record.webSocketHost.toLowerCase())) return null;
    result.webSocketHost = record.webSocketHost.toLowerCase();
  }

  return result;
}
