import { describe, expect, it, vi } from "vitest";
import type { ConnectionCoordinatorDO } from "../src/providers/worker-native/connection-coordinator-do";
import type { QuotaLedgerDO } from "../src/providers/worker-native/quota-ledger-do";
import {
  createInternalRelayRuntime,
  type InternalRelayRuntimeBindings
} from "../src/services/internal-relay-runtime";

const ENCRYPTION_KEYRING = JSON.stringify([{
  version: 1,
  secretBase64Url: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  status: "active"
}]);
const LOOKUP_KEYRING = JSON.stringify([{
  version: 1,
  secret: "lookup-secret-for-internal-relay-tests-0001",
  status: "active"
}]);

function bindings() {
  const coordinatorStub = {} as ConnectionCoordinatorDO;
  const quotaStub = {} as QuotaLedgerDO;
  const coordinatorGet = vi.fn(() => coordinatorStub);
  const quotaGet = vi.fn(() => quotaStub);
  const coordinatorIdFromName = vi.fn((name: string) => name as never);
  const quotaIdFromName = vi.fn((name: string) => name as never);

  const value: InternalRelayRuntimeBindings = {
    DB: {} as D1Database,
    VIRAN_CREDENTIAL_ENCRYPTION_KEYRING: ENCRYPTION_KEYRING,
    VIRAN_CREDENTIAL_LOOKUP_KEYRING: LOOKUP_KEYRING,
    CONNECTION_COORDINATOR: {
      idFromName: coordinatorIdFromName,
      get: coordinatorGet
    } as unknown as DurableObjectNamespace<ConnectionCoordinatorDO>,
    QUOTA_LEDGER: {
      idFromName: quotaIdFromName,
      get: quotaGet
    } as unknown as DurableObjectNamespace<QuotaLedgerDO>
  };

  return {
    value,
    coordinatorStub,
    quotaStub,
    coordinatorGet,
    quotaGet,
    coordinatorIdFromName,
    quotaIdFromName
  };
}

describe("internal Relay runtime composition", () => {
  it("fails closed when a required Durable Object namespace is missing", () => {
    const setup = bindings();
    setup.value.CONNECTION_COORDINATOR = undefined;

    expect(createInternalRelayRuntime(setup.value, {
      workerId: "worker-internal-0001",
      subscriptionId: "subscription-internal-0001"
    })).toBeNull();
    expect(setup.coordinatorGet).not.toHaveBeenCalled();
    expect(setup.quotaGet).not.toHaveBeenCalled();
  });

  it("fails closed for malformed identity before resolving any stub", () => {
    const setup = bindings();

    expect(createInternalRelayRuntime(setup.value, {
      workerId: " worker-internal-0001",
      subscriptionId: "subscription-internal-0001"
    })).toBeNull();
    expect(setup.coordinatorIdFromName).not.toHaveBeenCalled();
    expect(setup.quotaIdFromName).not.toHaveBeenCalled();
  });

  it("routes Coordinator by Worker ID and Ledger by Subscription ID", () => {
    const setup = bindings();

    const runtime = createInternalRelayRuntime(setup.value, {
      workerId: "worker-internal-0001",
      subscriptionId: "subscription-internal-0001"
    });

    expect(runtime).not.toBeNull();
    expect(runtime?.coordinator).toBe(setup.coordinatorStub);
    expect(runtime?.quotaLedger).toBe(setup.quotaStub);
    expect(setup.coordinatorIdFromName).toHaveBeenCalledExactlyOnceWith("worker-internal-0001");
    expect(setup.quotaIdFromName).toHaveBeenCalledExactlyOnceWith("subscription:subscription-internal-0001");
    expect(setup.coordinatorGet).toHaveBeenCalledExactlyOnceWith("worker-internal-0001");
    expect(setup.quotaGet).toHaveBeenCalledExactlyOnceWith("subscription:subscription-internal-0001");
    expect(typeof runtime?.ensureQuotaLedger).toBe("function");
    expect(typeof runtime?.authenticate).toBe("function");
  });

  it("does not resolve Durable Object stubs when credential keyrings are invalid", () => {
    const setup = bindings();
    setup.value.VIRAN_CREDENTIAL_LOOKUP_KEYRING = "[]";

    expect(createInternalRelayRuntime(setup.value, {
      workerId: "worker-internal-0001",
      subscriptionId: "subscription-internal-0001"
    })).toBeNull();
    expect(setup.coordinatorIdFromName).not.toHaveBeenCalled();
    expect(setup.quotaIdFromName).not.toHaveBeenCalled();
  });
});
