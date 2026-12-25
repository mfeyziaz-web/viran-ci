import type { ConnectionAdmissionCoordinator, ConnectionAdmissionQuotaLedger } from "../providers/worker-native/connection-admission-saga";
import type { RelayTerminalCoordinator, RelayTerminalQuotaLedger } from "../providers/worker-native/relay-terminal-orchestrator";
import type { ConnectionCoordinatorDO } from "../providers/worker-native/connection-coordinator-do";
import type { QuotaLedgerDO } from "../providers/worker-native/quota-ledger-do";
import { createVlessAuthenticationRuntime, type VlessAuthenticationRuntime } from "./vless-authentication-runtime";
import type { VlessCredentialRuntimeBindings } from "./vless-credential-runtime";
import {
  provisionQuotaLedger,
  type QuotaLedgerProvisioningResult
} from "./quota-ledger-provisioning";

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
  ensureQuotaLedger(nowMs: number): Promise<QuotaLedgerProvisioningResult>;
}

function canonicalId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value;
}

/**
 * Builds request-scoped adapters for the D1 credential resolver, per-Worker
 * Connection Coordinator and per-Subscription Quota Ledger.
 *
 * The ledger uses the same canonical Durable Object name as the D1 registry:
 * "subscription:<subscriptionId>". Before admission, callers must await
 * ensureQuotaLedger(nowMs); it provisions or reconciles the deterministic DO
 * and verifies its identity and commercial snapshot from D1.
 *
 * This composition does not register a route, choose a Grant policy, open a
 * socket, or start Relay. Missing bindings, malformed identity, or invalid
 * credential keyrings disable composition. There are no fallback identities.
 */
export function createInternalRelayRuntime(
  bindings: InternalRelayRuntimeBindings,
  identity: InternalRelayRuntimeIdentity
): InternalRelayRuntime | null {
  if (!canonicalId(identity?.workerId) ||
      !canonicalId(identity?.subscriptionId) ||
      !bindings.DB ||
      !bindings.CONNECTION_COORDINATOR ||
      !bindings.QUOTA_LEDGER) {
    return null;
  }

  const authenticate = createVlessAuthenticationRuntime(bindings);
  if (!authenticate) return null;

  const coordinator = bindings.CONNECTION_COORDINATOR.get(
    bindings.CONNECTION_COORDINATOR.idFromName(identity.workerId)
  );
  const ledgerKey = `subscription:${identity.subscriptionId}`;
  const quotaLedger = bindings.QUOTA_LEDGER.get(
    bindings.QUOTA_LEDGER.idFromName(ledgerKey)
  );

  return {
    authenticate,
    coordinator,
    quotaLedger,
    ensureQuotaLedger(nowMs: number) {
      return provisionQuotaLedger(
        { DB: bindings.DB as D1Database, QUOTA_LEDGER: bindings.QUOTA_LEDGER as DurableObjectNamespace<QuotaLedgerDO> },
        { subscriptionId: identity.subscriptionId, nowMs }
      );
    }
  };
}
