import {
  evaluateTcpDestination,
  type DestinationPolicyResult
} from "./destination-policy";
import {
  parseVlessTcpRequest,
  vlessUserIdMatches,
  type VlessTcpRequest
} from "./vless";

export type VlessTcpPreflightResult =
  | { status: "incomplete" }
  | {
      status: "rejected";
      code: string;
      destinationDecision?: Extract<DestinationPolicyResult, { allowed: false }>;
    }
  | {
      status: "ready";
      request: VlessTcpRequest;
      canonicalHost: string;
      addressFamily: 4 | 6 | "hostname";
    };

/**
 * Parses a VLESS TCP request, authenticates its embedded UUID against the
 * already-authorized credential, and validates the destination syntax/port.
 *
 * Hostnames are accepted only as unresolved input. DNS answer validation and
 * numeric-IP pinning must happen in the socket-opening stage before any dial.
 * This pure preflight does not check subscription/quota state, resolve DNS,
 * open sockets, or mutate accounting.
 */
export function preflightVlessTcpRequest(
  input: Uint8Array,
  expectedUserId: string
): VlessTcpPreflightResult {
  const parsed = parseVlessTcpRequest(input);
  if (parsed.status !== "parsed") return parsed;

  if (!vlessUserIdMatches(parsed.request.userId, expectedUserId)) {
    return { status: "rejected", code: "vless_user_not_authorized" };
  }

  const destination = evaluateTcpDestination(
    parsed.request.host,
    parsed.request.port
  );

  if (!destination.allowed) {
    // The VLESS parser has already validated hostname syntax. The policy
    // evaluator's hostname_not_supported result means DNS pinning is required,
    // not that the domain itself is malformed. Port policy is checked first.
    if (destination.reason !== "hostname_not_supported") {
      return {
        status: "rejected",
        code: "destination_not_allowed",
        destinationDecision: destination
      };
    }

    const canonicalHost = parsed.request.host.toLowerCase();
    return {
      status: "ready",
      request: { ...parsed.request, host: canonicalHost },
      canonicalHost,
      addressFamily: "hostname"
    };
  }

  return {
    status: "ready",
    request: {
      ...parsed.request,
      host: destination.canonicalHost,
      port: destination.port
    },
    canonicalHost: destination.canonicalHost,
    addressFamily: destination.addressFamily
  };
}
