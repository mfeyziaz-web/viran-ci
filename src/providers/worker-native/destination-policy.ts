import {
  IPV4_DENY_RANGES,
  IPV6_ALLOCATED_GUA_RANGES,
  IPV6_DENY_RANGES
} from "./destination-prefixes";
import type { Ipv4DenyRange, Ipv6DenyRange } from "./destination-prefixes";

export type DestinationPolicyResult =
  | {
      allowed: true;
      addressFamily: 4 | 6;
      canonicalHost: string;
      port: 80 | 443;
    }
  | {
      allowed: false;
      reason:
        | "invalid_host"
        | "hostname_not_supported"
        | "invalid_port"
        | "port_not_allowed"
        | "non_public_ipv4"
        | "non_global_ipv6";
    };

function parseIpv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function isInIpv4Range(address: number, base: number, prefix: number): boolean {
  const divisor = 2 ** (32 - prefix);
  return Math.floor(address / divisor) === Math.floor(base / divisor);
}

function isDeniedIpv4(address: number): boolean {
  return IPV4_DENY_RANGES.some(([base, prefix]: Ipv4DenyRange) =>
    isInIpv4Range(address, base, prefix)
  );
}

function parseIpv6(host: string): number[] | null {
  if (
    host.length === 0 ||
    host.includes("%") ||
    host.includes("[") ||
    host.includes("]") ||
    host.includes(".")
  ) {
    return null;
  }

  const compressionIndex = host.indexOf("::");
  if (compressionIndex !== -1 && host.indexOf("::", compressionIndex + 2) !== -1) {
    return null;
  }

  const hasCompression = compressionIndex !== -1;
  const leftText = hasCompression ? host.slice(0, compressionIndex) : host;
  const rightText = hasCompression ? host.slice(compressionIndex + 2) : "";

  const parseGroups = (value: string): number[] | null => {
    if (value === "") return [];
    const groups = value.split(":");
    const parsed: number[] = [];
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      parsed.push(Number.parseInt(group, 16));
    }
    return parsed;
  };

  const left = parseGroups(leftText);
  const right = parseGroups(rightText);
  if (!left || !right) return null;

  if (hasCompression) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...Array.from({ length: missing }, () => 0), ...right];
  }

  if (left.length !== 8) return null;
  return left;
}

function isInIpv6Range(
  groups: number[],
  [base, prefix]: Ipv6DenyRange
): boolean {
  const fullGroups = Math.floor(prefix / 16);
  const remainingBits = prefix % 16;

  for (let index = 0; index < fullGroups; index += 1) {
    if (groups[index] !== base[index]) return false;
  }

  if (remainingBits === 0) return true;

  const mask = (0xffff << (16 - remainingBits)) & 0xffff;
  return (groups[fullGroups] & mask) === (base[fullGroups] & mask);
}

function isDeniedIpv6(groups: number[]): boolean {
  // GUA membership alone is insufficient: IANA reserves unlisted portions
  // of 2000::/3 for future allocation. Require an explicit allocated-prefix
  // match first, then apply VIRAN's independent special-purpose deny policy.
  const isAllocated = IPV6_ALLOCATED_GUA_RANGES.some(range =>
    isInIpv6Range(groups, range)
  );
  if (!isAllocated) return true;

  return IPV6_DENY_RANGES.some(range => isInIpv6Range(groups, range));
}

/**
 * Conservative destination gate for the first TCP prototype.
 *
 * It accepts only strict IP literals and ports 80/443. Hostnames are
 * intentionally rejected because the current Workers TCP socket API does
 * not provide a proven validate-and-pin flow in this repository.
 *
 * This function performs no DNS lookup and never opens a socket.
 */
export function evaluateTcpDestination(
  host: string,
  port: number
): DestinationPolicyResult {
  if (typeof host !== "string" || host.length === 0 || host.length > 45) {
    return { allowed: false, reason: "invalid_host" };
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { allowed: false, reason: "invalid_port" };
  }

  if (port !== 80 && port !== 443) {
    return { allowed: false, reason: "port_not_allowed" };
  }

  const ipv4 = parseIpv4(host);
  if (ipv4 !== null) {
    if (isDeniedIpv4(ipv4)) {
      return { allowed: false, reason: "non_public_ipv4" };
    }
    return {
      allowed: true,
      addressFamily: 4,
      canonicalHost: [
        Math.floor(ipv4 / 16777216) % 256,
        Math.floor(ipv4 / 65536) % 256,
        Math.floor(ipv4 / 256) % 256,
        ipv4 % 256
      ].join("."),
      port
    };
  }

  if (host.includes(":")) {
    const ipv6 = parseIpv6(host);
    if (!ipv6) return { allowed: false, reason: "invalid_host" };
    if (isDeniedIpv6(ipv6)) {
      return { allowed: false, reason: "non_global_ipv6" };
    }

    return {
      allowed: true,
      addressFamily: 6,
      canonicalHost: ipv6.map(group => group.toString(16)).join(":"),
      port
    };
  }

  // No hostname may pass until resolver validation and destination pinning
  // are independently implemented and proven.
  return { allowed: false, reason: "hostname_not_supported" };
}
