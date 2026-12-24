import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ConnectionCoordinatorDO } from "../src/providers/worker-native/connection-coordinator-do";
import {
  admitWorkerConnection,
  type ConnectionAdmissionInput
} from "../src/providers/worker-native/connection-admission-saga";
import type { QuotaLedgerDO } from "../src/providers/worker-native/quota-ledger-do";

type SagaTestEnv = {
  CONNECTION_COORDINATOR: DurableObjectNamespace<ConnectionCoordinatorDO>;
  QUOTA_LEDGER: DurableObjectNamespace<QuotaLedgerDO>;
};
const sagaEnv = env as typeof env & SagaTestEnv;
let sequence = 0;

function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${String(sequence).padStart(5, "0")}`;
}

function makeInput(admissionId: string, workerId: string, subscriptionId: string): ConnectionAdmissionInput {
  const nowMs = Date.now();
  return {
    admissionId,
    workerId,
    assignmentId: `assignment-${admissionId}`,
    subscriptionId,
    sourceInstanceId: `source-${admissionId}`,
    measurementEpoch: `epoch-${admissionId}`,
    fencingToken: 1,
    nowMs,
    pendingExpiresAtMs: nowMs + 30_000,
    firstGrantBytes: 40,
    grantIssuedAtMs: nowMs,
    grantExpiresAtMs: nowMs + 60_000,
    grantReportingCutoffAtMs: nowMs + 660_000,
    activeLeaseExpiresAtMs: nowMs + 20_000
  };
}

async function makePair(input: ConnectionAdmissionInput, limitBytes = 100) {
  const coordinator = sagaEnv.CONNECTION_COORDINATOR.get(
    sagaEnv.CONNECTION_COORDINATOR.idFromName(input.workerId)
  );
  const quotaLedger = sagaEnv.QUOTA_LEDGER.get(
    sagaEnv.QUOTA_LEDGER.idFromName(`quota-${input.subscriptionId}`)
  );
  await quotaLedger.createLedger(input.subscriptionId, limitBytes, input.grantExpiresAtMs + 1_000_000);
  return { coordinator, quotaLedger };
}

describe("pre-Relay Connection Coordinator admission Saga", () => {
  it("reserves the connection, admits quota and activates idempotently", async () => {
    const input = makeInput(nextId("admission"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input);

    const first = await admitWorkerConnection(coordinator, quotaLedger, input);
    expect(first).toMatchObject({
      status: "admitted",
      connection: { state: "active", workerId: input.workerId },
      quota: {
        session: { status: "active", assignmentId: input.assignmentId },
        grant: { status: "open", grantedBytes: input.firstGrantBytes }
      },
      relayStarted: false
    });

    const retry = await admitWorkerConnection(coordinator, quotaLedger, input);
    expect(retry).toEqual(first);
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 1, totalConnections: 1 });
    expect((await quotaLedger.getState())?.reservedBytes).toBe(input.firstGrantBytes);
  });

  it("aborts pending reservation when quota admission is definitively rejected", async () => {
    const input = makeInput(nextId("quota-reject"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input, 10);

    const result = await admitWorkerConnection(coordinator, quotaLedger, input);
    expect(result).toMatchObject({
      status: "rejected",
      stage: "quota_admission",
      code: "quota_exhausted",
      reservationAborted: true,
      relayStarted: false
    });
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 0, totalConnections: 1 });
    expect((await coordinator.getStatus()).connections[0].state).toBe("aborted");
    expect((await quotaLedger.getState())?.sessions).toEqual({});
    expect((await quotaLedger.getState())?.reservedBytes).toBe(0);
  });

  it("keeps the pending slot when the quota response is unknown, then recovers by retry", async () => {
    const input = makeInput(nextId("quota-unknown"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input);
    const uncertainQuota = {
      admitSession: async (request: Parameters<QuotaLedgerDO["admitSession"]>[0]) => {
        await quotaLedger.admitSession(request);
        throw new Error("simulated lost response after commit");
      },
      closeSession: quotaLedger.closeSession.bind(quotaLedger)
    } as Pick<QuotaLedgerDO, "admitSession" | "closeSession">;

    const first = await admitWorkerConnection(coordinator, uncertainQuota, input);
    expect(first).toMatchObject({
      status: "reconciliation_required",
      stage: "quota_admission",
      code: "quota_admission_response_unknown",
      relayStarted: false
    });
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 1 });
    expect((await quotaLedger.getState())?.reservedBytes).toBe(input.firstGrantBytes);

    const recovered = await admitWorkerConnection(coordinator, quotaLedger, input);
    expect(recovered).toMatchObject({ status: "admitted", connection: { state: "active" } });
  });

  it("recovers an activation whose response was lost after the Coordinator committed", async () => {
    const input = makeInput(nextId("activate-unknown"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input);
    const uncertainCoordinator = {
      reserve: coordinator.reserve.bind(coordinator),
      abortPending: coordinator.abortPending.bind(coordinator),
      activate: async (request: Parameters<ConnectionCoordinatorDO["activate"]>[0]) => {
        await coordinator.activate(request);
        throw new Error("simulated lost response after commit");
      }
    } as Pick<ConnectionCoordinatorDO, "reserve" | "activate" | "abortPending">;

    const first = await admitWorkerConnection(uncertainCoordinator, quotaLedger, input);
    expect(first).toMatchObject({
      status: "reconciliation_required",
      stage: "coordinator_activate",
      code: "coordinator_activation_response_unknown",
      relayStarted: false
    });
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 1 });
    expect((await quotaLedger.getState())?.reservedBytes).toBe(input.firstGrantBytes);

    const recovered = await admitWorkerConnection(coordinator, quotaLedger, input);
    expect(recovered).toMatchObject({ status: "admitted", connection: { state: "active" } });
  });

  it("does not free a quota grant when activation is definitively rejected", async () => {
    const input = makeInput(nextId("activate-reject"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input);
    const rejectingCoordinator = {
      reserve: coordinator.reserve.bind(coordinator),
      abortPending: coordinator.abortPending.bind(coordinator),
      activate: async () => ({ ok: false as const, code: "forced_activation_rejection" })
    } as unknown as Pick<ConnectionCoordinatorDO, "reserve" | "activate" | "abortPending">;

    const result = await admitWorkerConnection(rejectingCoordinator, quotaLedger, input);
    expect(result).toMatchObject({
      status: "rejected",
      stage: "coordinator_activate",
      code: "forced_activation_rejection",
      reservationAborted: true,
      relayStarted: false
    });
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 0 });
    const quota = await quotaLedger.getState();
    expect(quota?.sessions[`${input.admissionId}:quota-session`].status).toBe("uncertain");
    expect(quota?.grants[`${input.admissionId}:first-grant`].status).toBe("uncertain");
    expect(quota?.reservedBytes).toBe(input.firstGrantBytes);
  });

  it("serializes concurrent retries of the same logical admission", async () => {
    const input = makeInput(nextId("concurrent"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input);
    const results = await Promise.all([
      admitWorkerConnection(coordinator, quotaLedger, input),
      admitWorkerConnection(coordinator, quotaLedger, input),
      admitWorkerConnection(coordinator, quotaLedger, input)
    ]);

    expect(results.every(result => result.status === "admitted")).toBe(true);
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 1, totalConnections: 1 });
    const state = await quotaLedger.getState();
    expect(state?.reservedBytes).toBe(input.firstGrantBytes);
    expect(Object.keys(state?.sessions ?? {})).toHaveLength(1);
    expect(Object.keys(state?.grants ?? {})).toHaveLength(1);
  });

  it("keeps a pending reservation when the reserve response is unknown", async () => {
    const input = makeInput(nextId("reserve-unknown"), nextId("worker"), nextId("subscription"));
    const { coordinator, quotaLedger } = await makePair(input);
    const uncertainCoordinator = {
      reserve: async (request: Parameters<ConnectionCoordinatorDO["reserve"]>[0]) => {
        await coordinator.reserve(request);
        throw new Error("simulated lost reserve response");
      },
      activate: coordinator.activate.bind(coordinator),
      abortPending: coordinator.abortPending.bind(coordinator)
    } as Pick<ConnectionCoordinatorDO, "reserve" | "activate" | "abortPending">;

    const first = await admitWorkerConnection(uncertainCoordinator, quotaLedger, input);
    expect(first).toMatchObject({
      status: "reconciliation_required",
      stage: "coordinator_reserve",
      code: "coordinator_reserve_response_unknown",
      relayStarted: false
    });
    expect(await coordinator.getStatus()).toMatchObject({ occupiedConnections: 1 });
    const recovered = await admitWorkerConnection(coordinator, quotaLedger, input);
    expect(recovered).toMatchObject({ status: "admitted", connection: { state: "active" } });
  });
});
