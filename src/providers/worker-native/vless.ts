/**
 * Strict parser for the first VLESS request carried by a binary WebSocket message.
 *
 * This module does not open sockets, authenticate a subscription, or provision
 * credentials. The caller must enforce policy and quota before dialing.
 */
export type VlessTcpRequest = {
  version: 0;
  userId: string;
  command: "tcp";
  host: string;
  port: number;
  headerLength: number;
  initialPayload: Uint8Array;
};

export type VlessParseResult =
  | { status: "incomplete" }
  | { status: "rejected"; code: string }
  | { status: "parsed"; request: VlessTcpRequest };

function uuidFromBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20)
  ].join("-");
}

function ipv4FromBytes(bytes: Uint8Array): string {
  return Array.from(bytes).join(".");
}

function ipv6FromBytes(bytes: Uint8Array): string {
  const groups: string[] = [];
  for (let offset = 0; offset < 16; offset += 2) {
    groups.push(((bytes[offset] << 8) | bytes[offset + 1]).toString(16));
  }
  return groups.join(":");
}

function isValidDomain(host: string): boolean {
  if (host.length === 0 || host.length > 253 || host.endsWith(".")) return false;
  return host.split(".").every(label =>
    label.length > 0 &&
    label.length <= 63 &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label)
  );
}

export function parseVlessTcpRequest(input: Uint8Array): VlessParseResult {
  // version + UUID + addons length
  if (input.byteLength < 18) return { status: "incomplete" };
  if (input[0] !== 0) return { status: "rejected", code: "unsupported_vless_version" };

  const userId = uuidFromBytes(input.subarray(1, 17));
  const addonsLength = input[17];

  // This profile supports no VLESS addons. Reject immediately instead of
  // buffering an unsupported addon body that can never be parsed.
  if (addonsLength !== 0) {
    return { status: "rejected", code: "unsupported_vless_addons" };
  }

  const commandOffset = 18;
  if (input.byteLength <= commandOffset) return { status: "incomplete" };

  const command = input[commandOffset];
  if (command !== 0x01) {
    return {
      status: "rejected",
      code: command === 0x02 ? "udp_not_supported" : "unsupported_vless_command"
    };
  }

  const portOffset = commandOffset + 1;
  const addressTypeOffset = portOffset + 2;
  if (input.byteLength <= addressTypeOffset) return { status: "incomplete" };

  const port = (input[portOffset] << 8) | input[portOffset + 1];
  if (port === 0) return { status: "rejected", code: "invalid_destination_port" };

  const addressType = input[addressTypeOffset];
  const addressOffset = addressTypeOffset + 1;
  let host: string;
  let headerLength: number;

  if (addressType === 0x01) {
    headerLength = addressOffset + 4;
    if (input.byteLength < headerLength) return { status: "incomplete" };
    host = ipv4FromBytes(input.subarray(addressOffset, headerLength));
  } else if (addressType === 0x03) {
    headerLength = addressOffset + 16;
    if (input.byteLength < headerLength) return { status: "incomplete" };
    host = ipv6FromBytes(input.subarray(addressOffset, headerLength));
  } else if (addressType === 0x02) {
    if (input.byteLength <= addressOffset) return { status: "incomplete" };
    const domainLength = input[addressOffset];
    if (domainLength === 0) return { status: "rejected", code: "invalid_destination_host" };
    headerLength = addressOffset + 1 + domainLength;
    if (input.byteLength < headerLength) return { status: "incomplete" };
    try {
      host = new TextDecoder("utf-8", { fatal: true }).decode(
        input.subarray(addressOffset + 1, headerLength)
      );
    } catch {
      return { status: "rejected", code: "invalid_destination_host" };
    }
    if (!isValidDomain(host)) {
      return { status: "rejected", code: "invalid_destination_host" };
    }
  } else {
    return { status: "rejected", code: "unsupported_address_type" };
  }

  return {
    status: "parsed",
    request: {
      version: 0,
      userId,
      command: "tcp",
      host,
      port,
      headerLength,
      initialPayload: input.slice(headerLength)
    }
  };
}

function uuidToBytes(value: string): Uint8Array | null {
  const isCompact = /^[a-fA-F0-9]{32}$/.test(value);
  const isCanonicalDashed =
    /^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$/.test(value);
  if (!isCompact && !isCanonicalDashed) return null;
  const normalized = value.replace(/-/g, "");
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(normalized.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Fixed-length comparison; does not reveal the first mismatching UUID byte. */
export function vlessUserIdMatches(actual: string, expected: string): boolean {
  const actualBytes = uuidToBytes(actual);
  const expectedBytes = uuidToBytes(expected);
  if (!actualBytes || !expectedBytes) return false;
  let difference = 0;
  for (let index = 0; index < 16; index += 1) {
    difference |= actualBytes[index] ^ expectedBytes[index];
  }
  return difference === 0;
}
