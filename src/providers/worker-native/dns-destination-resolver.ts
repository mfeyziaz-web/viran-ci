import { evaluateTcpDestination } from "./destination-policy";

export interface TcpDnsResolver {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
}

export type ResolvedTcpAddress = {
  address: string;
  addressFamily: 4 | 6;
  port: 80 | 443;
};

export type TcpDnsResolutionResult =
  | {
      allowed: true;
      hostname: string;
      addresses: ResolvedTcpAddress[];
    }
  | {
      allowed: false;
      reason:
        | "invalid_hostname"
        | "port_not_allowed"
        | "dns_no_records"
        | "dns_resolution_failed"
        | "unsafe_dns_answer";
    };

function isValidDnsHostname(hostname: string): boolean {
  if (
    hostname.length === 0 ||
    hostname.length > 253 ||
    hostname.endsWith(".") ||
    hostname.includes(":") ||
    hostname.includes("/") ||
    hostname.includes("%")
  ) {
    return false;
  }

  return hostname.split(".").every(label =>
    label.length > 0 &&
    label.length <= 63 &&
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label)
  );
}

function isNoDataError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENODATA"
  );
}

/**
 * Resolves a domain and validates the complete A/AAAA answer set before
 * returning any address. The caller must connect to one of the returned
 * numeric IP literals, never to the original hostname, to preserve pinning.
 *
 * ENODATA for one address family is normal when the other family has records.
 * Every other resolver error fails closed. If even one returned address is
 * denied by the destination policy, the entire answer set is rejected.
 */
export async function resolvePolicyCheckedTcpDestination(
  hostname: string,
  port: number,
  resolver: TcpDnsResolver
): Promise<TcpDnsResolutionResult> {
  if (!isValidDnsHostname(hostname)) {
    return { allowed: false, reason: "invalid_hostname" };
  }

  if (port !== 80 && port !== 443) {
    return { allowed: false, reason: "port_not_allowed" };
  }

  const canonicalHostname = hostname.toLowerCase();
  const [ipv4Result, ipv6Result] = await Promise.allSettled([
    resolver.resolve4(canonicalHostname),
    resolver.resolve6(canonicalHostname)
  ]);

  const records: string[] = [];

  for (const result of [ipv4Result, ipv6Result]) {
    if (result.status === "fulfilled") {
      records.push(...result.value);
      continue;
    }

    if (!isNoDataError(result.reason)) {
      return { allowed: false, reason: "dns_resolution_failed" };
    }
  }

  if (records.length === 0) {
    return { allowed: false, reason: "dns_no_records" };
  }

  const addresses = new Map<string, ResolvedTcpAddress>();

  for (const record of records) {
    const decision = evaluateTcpDestination(record, port);
    if (!decision.allowed) {
      return { allowed: false, reason: "unsafe_dns_answer" };
    }

    addresses.set(decision.canonicalHost, {
      address: decision.canonicalHost,
      addressFamily: decision.addressFamily,
      port: decision.port
    });
  }

  return {
    allowed: true,
    hostname: canonicalHostname,
    addresses: [...addresses.values()]
  };
}
