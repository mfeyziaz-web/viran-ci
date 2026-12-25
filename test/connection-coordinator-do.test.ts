import { env } from "cloudflare:workers";
import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ConnectionCoordinatorDO } from "../src/providers/worker-native/connection-coordinator-do";

type CoordinatorTestEnv = {
  CONNECTION_COORDINATOR: DurableObjectNamespace<ConnectionCoordinatorDO>;
};
const coordinatorEnv = env as typeof env & CoordinatorTestEnv;
let sequence = 0;

function newStub(workerId?: string) {
  sequence += 1;
  const canonicalWorkerId = workerId ?? `worker-internal-${String(sequence).padStart(4, "0")}`;
  const id = coordinatorEnv.CONNECTION_COORDINATOR.idFromName(canonicalWorkerId);
  return coordinatorEnv.CONNECTION_COORDINATOR.get(id);
}

function reserveInput(connectionId: string, commandId: string) {
  return {
    connectionId,
    assignmentId: "assignment-internal-0001",
    subscriptionId: "subscription-internal-0001",
    quotaSessionId: `quota-session-${connectionId}`,
    sourceInstanceId: "source-instance-0001",
    measurementEpoch: "measurement-epoch-0001",
    commandId,
    payloadHash: `hash-${commandId}`,
    nowMs: 1_900_000_000_000,
    pendingExpiresAtMs: 1_900_000_010_000,
    fencingToken: 1
  };
}

describe("SQLite-backed Connection Coordinator Durable Object", () => {
  it("persists one Worker-scoped connection record and reports occupied slots", async () => {
    const stub = newStub();
    const result = await stub.reserve(reserveInput("connection-0001", "reserve-command-0001"));
    expect(result).toMatchObject({
      ok: true,
      replayed: false,
      value: { connectionId: "connection-0001", workerId: "worker-internal-0001", state: "pending" }
    });
    expect(await stub.getStatus()).toMatchObject({
      workerId: "worker-internal-0001",
      totalConnections: 1,
      occupiedConnections: 1
    });
  });

  it("serializes concurrent commands and deduplicates a concurrent retry", async () => {
    const stub = newStub();
    const request = reserveInput("connection-concurrent-0001", "reserve-concurrent-0001");
    const [first, retry] = await Promise.all([stub.reserve(request), stub.reserve(request)]);
    expect([first, retry].filter(item => item.ok && item.replayed)).toHaveLength(1);
    expect([first, retry].filter(item => item.ok && !item.replayed)).toHaveLength(1);
    expect(await stub.getStatus()).toMatchObject({
      totalConnections: 1,
      occupiedConnections: 1
    });
  });

  it("keeps records and command receipts after object eviction and reactivation", async () => {
    const stub = newStub("worker-restart-0001");
    const request = reserveInput("connection-restart-0001", "reserve-restart-0001");
    const first = await stub.reserve(request);
    expect(first.ok).toBe(true);

    await evictDurableObject(stub);

    expect(await stub.getStatus()).toMatchObject({
      workerId: "worker-restart-0001",
      totalConnections: 1,
      occupiedConnections: 1
    });
    expect(await stub.reserve(request)).toMatchObject({ ok: true, replayed: true });
  });

  it("keeps a revoked connection occupied until explicit Relay close confirmation", async () => {
    const stub = newStub();
    const reservation = await stub.reserve(reserveInput("connection-revoke-0001", "reserve-revoke-0001"));
    expect(reservation.ok).toBe(true);

    const activation = await stub.activate({
      connectionId: "connection-revoke-0001",
      commandId: "activate-revoke-0001",
      payloadHash: "activate-revoke-hash",
      fencingToken: 1,
      nowMs: 1_900_000_001_000,
      leaseExpiresAtMs: 1_900_000_031_000
    });
    expect(activation.ok).toBe(true);

    const revoked = await stub.revoke({
      connectionId: "connection-revoke-0001",
      commandId: "revoke-0001",
      payloadHash: "revoke-hash",
      fencingToken: 1
    });
    expect(revoked).toMatchObject({ ok: true, value: { state: "revoked" } });
    expect(await stub.getStatus()).toMatchObject({ occupiedConnections: 1 });

    expect(await stub.confirmClose({
      connectionId: "connection-revoke-0001",
      commandId: "close-revoke-direct-0001",
      payloadHash: "close-revoke-direct-hash",
      fencingToken: 1,
      closeEvidenceId: "relay-close-evidence-direct-0001",
      closedAtMs: 1_900_000_001_500
    })).toMatchObject({ ok: false, code: "connection_not_closing" });
    const closing = await stub.beginClose({
      connectionId: "connection-revoke-0001",
      commandId: "begin-close-revoke-0001",
      payloadHash: "begin-close-revoke-hash",
      fencingToken: 1,
      nowMs: 1_900_000_001_750
    });
    expect(closing).toMatchObject({ ok: true, value: { state: "closing" } });
    const closed = await stub.confirmClose({
      connectionId: "connection-revoke-0001",
      commandId: "close-revoke-0001",
      payloadHash: "close-revoke-hash",
      fencingToken: 1,
      closeEvidenceId: "relay-close-evidence-0001",
      closedAtMs: 1_900_000_002_000
    });
    expect(closed).toMatchObject({ ok: true, value: { state: "closed" } });
    expect(await stub.getStatus()).toMatchObject({ occupiedConnections: 0 });
  });

  it("persists a distinct pre-Relay abort and releases only the pending slot", async () => {
    const stub = newStub("worker-abort-pending-0001");
    const reservation = await stub.reserve(reserveInput("connection-abort-0001", "reserve-abort-0001"));
    expect(reservation.ok).toBe(true);

    const aborted = await stub.abortPending({
      connectionId: "connection-abort-0001",
      commandId: "abort-pending-0001",
      payloadHash: "abort-pending-hash-0001",
      fencingToken: 1,
      abortEvidenceId: "admission-no-relay-handoff-0001",
      abortedAtMs: 1_900_000_002_000,
      relayHandoff: "not_started"
    });
    expect(aborted).toMatchObject({
      ok: true,
      value: { state: "aborted", closeEvidenceId: null, abortEvidenceId: "admission-no-relay-handoff-0001" }
    });
    expect(await stub.getStatus()).toMatchObject({
      totalConnections: 1,
      occupiedConnections: 0,
      connections: [{ connectionId: "connection-abort-0001", state: "aborted" }]
    });
    expect(await stub.abortPending({
      connectionId: "connection-abort-0001",
      commandId: "abort-pending-0001",
      payloadHash: "abort-pending-hash-0001",
      fencingToken: 1,
      abortEvidenceId: "admission-no-relay-handoff-0001",
      abortedAtMs: 1_900_000_002_000,
      relayHandoff: "not_started"
    })).toMatchObject({ ok: true, replayed: true });
  });

  it("keeps different Worker identities isolated", async () => {
    const first = newStub("worker-isolation-a");
    const second = newStub("worker-isolation-b");
    await first.reserve(reserveInput("connection-worker-a", "reserve-worker-a"));
    expect(await second.getStatus()).toMatchObject({
      workerId: "worker-isolation-b",
      totalConnections: 0,
      occupiedConnections: 0
    });
  });
});
