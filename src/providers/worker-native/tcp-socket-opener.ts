import {
  evaluateTcpDestination,
  type DestinationPolicyResult
} from "./destination-policy";
import {
  resolvePolicyCheckedTcpDestination,
  type TcpDnsResolver
} from "./dns-destination-resolver";

export interface TcpSocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  close(): Promise<void> | void;
}

export interface TcpSocketAddress {
  hostname: string;
  port: 80 | 443;
}

export interface TcpSocketOptions {
  secureTransport: "off";
  allowHalfOpen: false;
}

export type TcpConnect = (
  address: TcpSocketAddress,
  options: TcpSocketOptions
) => TcpSocketLike;

type DeniedDestination = Extract<DestinationPolicyResult, { allowed: false }>;

export type TcpSocketOpenResult =
  | {
      allowed: true;
      destination: Extract<DestinationPolicyResult, { allowed: true }>;
      socket: TcpSocketLike;
    }
  | {
      allowed: false;
      decision:
        | DeniedDestination
        | {
            allowed: false;
            reason:
              | "dns_no_records"
              | "dns_resolution_failed"
              | "unsafe_dns_answer";
          };
    };

const SOCKET_OPTIONS: TcpSocketOptions = {
  secureTransport: "off",
  allowHalfOpen: false
};

async function connectValidatedAddress(
  address: string,
  port: 80 | 443,
  connectTcp: TcpConnect
): Promise<TcpSocketOpenResult> {
  const decision = evaluateTcpDestination(address, port);
  if (!decision.allowed) {
    return { allowed: false, decision };
  }

  const socket = connectTcp(
    { hostname: decision.canonicalHost, port: decision.port },
    SOCKET_OPTIONS
  );

  try {
    await socket.opened;
  } catch (error) {
    await Promise.allSettled([Promise.resolve().then(() => socket.close())]);
    throw error;
  }

  return { allowed: true, destination: decision, socket };
}

/**
 * Resolves hostnames, validates every A/AAAA answer, and connects only to
 * numeric validated IP literals. It never passes the original hostname to
 * the TCP connector, preventing DNS rebinding between validation and dial.
 */
export async function openPolicyCheckedTcpSocket(
  host: string,
  port: number,
  connectTcp: TcpConnect,
  resolver?: TcpDnsResolver
): Promise<TcpSocketOpenResult> {
  const directDecision = evaluateTcpDestination(host, port);
  if (directDecision.allowed) {
    return connectValidatedAddress(
      directDecision.canonicalHost,
      directDecision.port,
      connectTcp
    );
  }

  if (directDecision.reason !== "hostname_not_supported" || !resolver) {
    return { allowed: false, decision: directDecision };
  }

  const resolution = await resolvePolicyCheckedTcpDestination(host, port, resolver);
  if (!resolution.allowed) {
    return {
      allowed: false,
      decision: {
        allowed: false,
        reason: resolution.reason === "invalid_hostname" ? "invalid_host" : resolution.reason
      }
    };
  }

  let lastError: unknown;
  for (const address of resolution.addresses) {
    try {
      return await connectValidatedAddress(
        address.address,
        address.port,
        connectTcp
      );
    } catch (error) {
      lastError = error;
    }
  }

  if (lastError !== undefined) throw lastError;

  return {
    allowed: false,
    decision: { allowed: false, reason: "dns_no_records" }
  };
}
