import type { ConnectionAdmissionCoordinator, ConnectionAdmissionQuotaLedger } from "../providers/worker-native/connection-admission-saga";
import type { RelayTerminalCoordinator, RelayTerminalQuotaLedger } from "../providers/worker-native/relay-terminal-orchestrator";
import type { ConnectionCoordinatorDO } from "../providers/worker-native/connection-coordinator-do";
import type { QuotaLedgerDO } from "../providers/worker-native/quota-ledger-do";
import { createVlessAuthenticationRuntime, type VlessAuthenticationRuntime } from "./vless-authentication-runtime";
import type { VlessCredentialRuntimeBindings } from "./vless-credential-runtime";

export interface InternalRelayRuntimeBindings extends VlessCredentialRuntimeBindings {
  CONNECTION_COORDINATOR?: DurableObjectNamespace<ConnectionCoordinatorDO>;
  QUOTA_LEDGER?: DurableObjectNamespace<QuotaLedgerDO>;
}

export interface InternalRelayRuntimeIdentity {
  workerId: string;
  subscriptionId: string;
}

export interface InternalRelayRuntime {
  authenticate: VlessAuthenticationRuntime;
  coordinator: ConnectionAdmissionCoordinator & RelayTerminalCoordinator;
  quotaLedger: ConnectionAdmissionQuotaLedger & RelayTerminalQuotaLedger;
}

function canonicalId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value;
}

/**
 * Builds request-scoped adapters for the already-implemented D1 credential
 * resolver, per-Worker Connection Coordinator and per-Subscription Quota
 * Ledger. It only resolves Durable Object stubs; it does not initialize a
 * ledger, reserve capacity, admit a session, issue a grant, open a socket,
 * register a route, or start Relay.
 *
 * The namespace names are intentionally explicit:
 * - Connection Coordinator is keyed by the authenticated VIRAN Worker ID.
 * - Quota Ledger is keyed by the authenticated Subscription ID.
 *
 * Missing bindings, malformed identity, or invalid credential keyrings disable
 * composition. There are no fallback namespaces or generated identities.
 */
export function createInternalRelayRuntime(
  bindings: InternalRelayRuntimeBindings,
  identity: InternalRelayRuntimeIdentity
): InternalRelayRuntime | null {
  if (!canonicalId(identity?.workerId) ||
      !canonicalId(identity?.subscriptionId) ||
      !bindings.CONNECTION_COORDINATOR ||
      !bindings.QUOTA_LEDGER) {
    return null;
  }

  const authenticate = createVlessAuthenticationRuntime(bindings);
  if (!authenticate) return null;

  const coordinatorId = bindings.CONNECTION_COORDINATOR.idFromName(identity.workerId);
  const quotaLedgerId = bindings.QUOTA_LEDGER.idFromName(identity.subscriptionId);

  const coordinator = bindings.CONNECTION_COORDINATOR.get(coordinatorId);
  const quotaLedger = bindings.QUOTA_LEDGER.get(quotaLedgerId);

  return {
    authenticate,
    coordinator,
    quotaLedger
  };
}
