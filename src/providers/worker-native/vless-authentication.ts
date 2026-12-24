import {
  parseVlessTcpRequest,
  vlessUserIdMatches,
  type VlessTcpRequest
} from "./vless";
import { preflightVlessTcpRequest } from "./vless-tcp-preflight";
import type { ActiveCredentialResolution } from "../../services/active-credential-resolver";

export type AuthenticatedVlessIdentity = {
  credentialId: string;
  credentialVersion: number;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  vlessUserId: string;
  expiresAt: number | null;
};

export type VlessCredentialResolver = (
  userId: string,
  now: number
) => Promise<ActiveCredentialResolution>;

export type VlessAuthenticationResult =
  | { status: "incomplete" }
  | { status: "rejected"; code: string }
  | {
      status: "ready";
      identity: AuthenticatedVlessIdentity;
      request: VlessTcpRequest;
    };

/**
 * Resolves the UUID from the first VLESS TCP request against the authoritative
 * active-credential resolver, then applies the existing VLESS/destination
 * preflight. This function performs no socket operation, Relay handoff,
 * quota mutation, or payload forwarding.
 *
 * The resolver's decrypted customer config and customer identity are
 * intentionally not returned to the Data Plane caller.
 */
export async function authenticateVlessTcpRequest(
  input: Uint8Array,
  now: number,
  resolveCredential: VlessCredentialResolver
): Promise<VlessAuthenticationResult> {
  if (!(input instanceof Uint8Array) ||
      !Number.isSafeInteger(now) || now <= 0) {
    return { status: "rejected", code: "invalid_vless_authentication_input" };
  }

  const parsed = parseVlessTcpRequest(input);
  if (parsed.status !== "parsed") return parsed;

  let credential: ActiveCredentialResolution;
  try {
    credential = await resolveCredential(parsed.request.userId, now);
  } catch {
    return { status: "rejected", code: "credential_resolution_unavailable" };
  }

  if (credential.status !== "active" ||
      !vlessUserIdMatches(parsed.request.userId, credential.vlessUserId)) {
    return { status: "rejected", code: "credential_not_authorized" };
  }

  const preflight = preflightVlessTcpRequest(input, credential.vlessUserId);
  if (preflight.status !== "ready") {
    return preflight.status === "incomplete"
      ? { status: "incomplete" }
      : { status: "rejected", code: preflight.code };
  }

  return {
    status: "ready",
    identity: {
      credentialId: credential.credentialId,
      credentialVersion: credential.credentialVersion,
      subscriptionId: credential.subscriptionId,
      assignmentId: credential.assignmentId,
      workerId: credential.workerId,
      vlessUserId: credential.vlessUserId,
      expiresAt: credential.expiresAt
    },
    request: preflight.request
  };
}
