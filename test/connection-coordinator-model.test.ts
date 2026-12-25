import { describe, expect, it } from "vitest";
import {
  abortPendingConnection,
  activateConnection,
  beginConnectionClose,
  confirmConnectionClose,
  connectionCoordinatorInvariantHolds,
  connectionOccupiesSlot,
  createConnectionCoordinator,
  markConnectionUncertain,
  occupiedConnectionCount,
  reserveConnection,
  renewConnection,
  revokeConnection
} from "../src/providers/worker-native/connection-coordinator-model";

const NOW = 1_900_000_000_000;
const IDENTITY = {
  connectionId: "connection-00000001",
  workerId: "worker-00000001",
  assignmentId: "assignment-000001",
  subscriptionId: "subscription-0001",
  quotaSessionId: "quota-session-0001",
  sourceInstanceId: "source-instance-01",
  measurementEpoch: "epoch-00000001"
};

function reserve(state = createConnectionCoordinator(IDENTITY.workerId)) {
  const result = reserveConnection(state, {
    ...IDENTITY,
    commandId: "reserve-command-0001",
    payloadHash: "reserve-hash-0001",
    nowMs: NOW,
    pendingExpiresAtMs: NOW + 10_000,
    fencingToken: 1
  });
  if (!result.ok) throw new Error(result.code);
  return result.state;
}

function activate(state: ReturnType<typeof reserve>) {
  const result = activateConnection(state, {
    commandId: "activate-command-01",
    payloadHash: "activate-hash-01",
    connectionId: IDENTITY.connectionId,
    fencingToken: 1,
    nowMs: NOW + 1_000,
    leaseExpiresAtMs: NOW + 31_000
  });
  if (!result.ok) throw new Error(result.code);
  return result.state;
}

describe("pure Connection Coordinator model", () => {
  it("creates a pending reservation and counts it as occupied", () => {
    const state = reserve();
    expect(state.connections[IDENTITY.connectionId].state).toBe("pending");
    expect(occupiedConnectionCount(state)).toBe(1);
    expect(connectionCoordinatorInvariantHolds(state)).toBe(true);
  });

  it("activates only a live pending reservation with its fencing token", () => {
    const state = reserve();
    expect(activateConnection(state, {
      commandId: "activate-command-02",
      payloadHash: "activate-hash-02",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 10_000,
      leaseExpiresAtMs: NOW + 40_000
    })).toMatchObject({ ok: false, code: "pending_reservation_expired" });

    expect(activateConnection(state, {
      commandId: "activate-command-03",
      payloadHash: "activate-hash-03",
      connectionId: IDENTITY.connectionId,
      fencingToken: 2,
      nowMs: NOW + 1_000,
      leaseExpiresAtMs: NOW + 31_000
    })).toMatchObject({ ok: false, code: "stale_fencing_token" });

    const active = activate(state);
    expect(active.connections[IDENTITY.connectionId].state).toBe("active");
    expect(connectionCoordinatorInvariantHolds(active)).toBe(true);
  });

  it("replays an identical command and rejects command-id payload conflicts", () => {
    const state = reserve();
    const retry = reserveConnection(state, {
      ...IDENTITY,
      commandId: "reserve-command-0001",
      payloadHash: "reserve-hash-0001",
      nowMs: NOW,
      pendingExpiresAtMs: NOW + 10_000,
      fencingToken: 1
    });
    expect(retry).toMatchObject({ ok: true, replayed: true });
    expect(retry.ok && retry.state).toBe(state);

    const conflict = reserveConnection(state, {
      ...IDENTITY,
      commandId: "reserve-command-0001",
      payloadHash: "different-payload-hash",
      nowMs: NOW,
      pendingExpiresAtMs: NOW + 10_000,
      fencingToken: 1
    });
    expect(conflict).toMatchObject({ ok: false, code: "command_id_conflict" });
  });

  it("rejects connection ID reuse, even with the same immutable identity", () => {
    const state = reserve();
    expect(reserveConnection(state, {
      ...IDENTITY,
      commandId: "reserve-command-0002",
      payloadHash: "reserve-hash-0002",
      nowMs: NOW + 1,
      pendingExpiresAtMs: NOW + 10_001,
      fencingToken: 1
    })).toMatchObject({ ok: false, code: "connection_id_already_used" });
  });

  it("renews only the owning active source and advances the lease", () => {
    const state = activate(reserve());
    const renewed = renewConnection(state, {
      commandId: "renew-command-0001",
      payloadHash: "renew-hash-0001",
      connectionId: IDENTITY.connectionId,
      sourceInstanceId: IDENTITY.sourceInstanceId,
      measurementEpoch: IDENTITY.measurementEpoch,
      fencingToken: 1,
      nowMs: NOW + 5_000,
      leaseExpiresAtMs: NOW + 60_000
    });
    expect(renewed).toMatchObject({ ok: true, value: { state: "active" } });
    if (renewed.ok) expect(renewed.value.leaseExpiresAtMs).toBe(NOW + 60_000);

    expect(renewConnection(state, {
      commandId: "renew-command-0002",
      payloadHash: "renew-hash-0002",
      connectionId: IDENTITY.connectionId,
      sourceInstanceId: "stale-source-instance",
      measurementEpoch: IDENTITY.measurementEpoch,
      fencingToken: 1,
      nowMs: NOW + 5_000,
      leaseExpiresAtMs: NOW + 60_000
    })).toMatchObject({ ok: false, code: "stale_connection_owner" });
  });

  it("does not free an active slot on begin-close or lease uncertainty", () => {
    let state = activate(reserve());
    const closing = beginConnectionClose(state, {
      commandId: "close-start-command",
      payloadHash: "close-start-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 2_000
    });
    expect(closing).toMatchObject({ ok: true, value: { state: "closing" } });
    if (!closing.ok) return;
    state = closing.state;
    expect(occupiedConnectionCount(state)).toBe(1);

    const uncertain = markConnectionUncertain(state, {
      commandId: "uncertain-command",
      payloadHash: "uncertain-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 31_000
    });
    expect(uncertain).toMatchObject({ ok: true, value: { state: "uncertain" } });
    if (uncertain.ok) state = uncertain.state;
    expect(occupiedConnectionCount(state)).toBe(1);
    expect(connectionCoordinatorInvariantHolds(state)).toBe(true);
  });

  it("releases a slot only after explicit close evidence", () => {
    const pending = reserve();
    expect(confirmConnectionClose(pending, {
      commandId: "close-confirm-too-early",
      payloadHash: "close-confirm-hash-0",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      closeEvidenceId: "relay-close-evidence-0001",
      closedAtMs: NOW + 2_000
    })).toMatchObject({ ok: false, code: "pending_connection_has_no_relay_close" });

    const active = activate(pending);
    expect(confirmConnectionClose(active, {
      commandId: "close-confirm-active",
      payloadHash: "close-confirm-active-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      closeEvidenceId: "relay-close-active-evidence",
      closedAtMs: NOW + 2_500
    })).toMatchObject({ ok: false, code: "connection_not_closing" });

    const closing = beginConnectionClose(active, {
      commandId: "close-confirm-command",
      payloadHash: "close-confirm-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 2_750
    });
    expect(closing).toMatchObject({ ok: true, value: { state: "closing" } });
    if (!closing.ok) return;
    const closed = confirmConnectionClose(closing.state, {
      commandId: "close-confirm-final",
      payloadHash: "close-confirm-final-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      closeEvidenceId: "relay-close-evidence-0001",
      closedAtMs: NOW + 3_000
    });
    expect(closed).toMatchObject({ ok: true, value: { state: "closed" } });
    if (closed.ok) {
      expect(occupiedConnectionCount(closed.state)).toBe(0);
      expect(connectionOccupiesSlot(closed.value)).toBe(false);
      expect(connectionCoordinatorInvariantHolds(closed.state)).toBe(true);
    }
  });

  it("keeps revoked connections occupied until close is confirmed", () => {
    const state = activate(reserve());
    const revoked = revokeConnection(state, {
      commandId: "revoke-command-01",
      payloadHash: "revoke-hash-01",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1
    });
    expect(revoked).toMatchObject({ ok: true, value: { state: "revoked" } });
    if (!revoked.ok) return;
    expect(occupiedConnectionCount(revoked.state)).toBe(1);

    expect(confirmConnectionClose(revoked.state, {
      commandId: "close-revoked-direct-command",
      payloadHash: "close-revoked-direct-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      closeEvidenceId: "relay-close-after-revoke-direct",
      closedAtMs: NOW + 3_500
    })).toMatchObject({ ok: false, code: "connection_not_closing" });
    const closing = beginConnectionClose(revoked.state, {
      commandId: "begin-close-revoked-command",
      payloadHash: "begin-close-revoked-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 3_750
    });
    expect(closing).toMatchObject({ ok: true, value: { state: "closing" } });
    if (!closing.ok) return;
    const closed = confirmConnectionClose(closing.state, {
      commandId: "close-revoked-command",
      payloadHash: "close-revoked-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      closeEvidenceId: "relay-close-after-revoke",
      closedAtMs: NOW + 4_000
    });
    expect(closed).toMatchObject({ ok: true, value: { state: "closed" } });
    if (closed.ok) expect(occupiedConnectionCount(closed.state)).toBe(0);
  });

  it("does not mark a connection uncertain before its lease expires", () => {
    const state = activate(reserve());
    expect(markConnectionUncertain(state, {
      commandId: "early-uncertain-command",
      payloadHash: "early-uncertain-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 30_999
    })).toMatchObject({ ok: false, code: "connection_lease_not_expired" });
  });

  it("rejects stale fencing tokens and malformed identities", () => {
    const state = reserve();
    expect(revokeConnection(state, {
      commandId: "stale-revoke-command",
      payloadHash: "stale-revoke-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 9
    })).toMatchObject({ ok: false, code: "stale_fencing_token" });

    expect(reserveConnection(state, {
      ...IDENTITY,
      workerId: "another-worker-0001",
      commandId: "wrong-worker-command",
      payloadHash: "wrong-worker-hash",
      nowMs: NOW,
      pendingExpiresAtMs: NOW + 10_000,
      fencingToken: 1
    })).toMatchObject({ ok: false, code: "invalid_reservation" });
  });

  it("aborts only a pending reservation with pre-Relay evidence and frees its slot", () => {
    const pending = reserve();
    const aborted = abortPendingConnection(pending, {
      commandId: "abort-pending-command-01",
      payloadHash: "abort-pending-hash-01",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      abortEvidenceId: "admission-no-relay-handoff-0001",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    });
    expect(aborted).toMatchObject({
      ok: true,
      value: {
        state: "aborted",
        abortEvidenceId: "admission-no-relay-handoff-0001",
        closeEvidenceId: null
      }
    });
    if (!aborted.ok) return;
    expect(occupiedConnectionCount(aborted.state)).toBe(0);
    expect(connectionOccupiesSlot(aborted.value)).toBe(false);
    expect(connectionCoordinatorInvariantHolds(aborted.state)).toBe(true);
    expect(abortPendingConnection(aborted.state, {
      commandId: "abort-pending-command-01",
      payloadHash: "abort-pending-hash-01",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      abortEvidenceId: "admission-no-relay-handoff-0001",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    })).toMatchObject({ ok: true, replayed: true });
  });

  it("does not allow abort to impersonate Relay close or abort an active connection", () => {
    const active = activate(reserve());
    expect(abortPendingConnection(active, {
      commandId: "abort-active-command-01",
      payloadHash: "abort-active-hash-01",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      abortEvidenceId: "admission-no-relay-handoff-0002",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    })).toMatchObject({ ok: false, code: "only_pending_connection_can_be_aborted" });
  });

  it("rejects malformed or reused abort evidence", () => {
    const pending = reserve();
    expect(abortPendingConnection(pending, {
      commandId: "abort-invalid-command-01",
      payloadHash: "abort-invalid-hash-01",
      connectionId: IDENTITY.connectionId,
      fencingToken: 9,
      abortEvidenceId: "admission-no-relay-handoff-invalid",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    })).toMatchObject({ ok: false, code: "stale_fencing_token" });
    expect(abortPendingConnection(pending, {
      commandId: "abort-invalid-command-02",
      payloadHash: "abort-invalid-hash-02",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      abortEvidenceId: " ",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    })).toMatchObject({ ok: false, code: "invalid_abort_evidence" });
    const first = abortPendingConnection(pending, {
      commandId: "abort-valid-command-01",
      payloadHash: "abort-valid-hash-01",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      abortEvidenceId: "unique-abort-evidence-0001",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const secondState = reserveConnection(first.state, {
      ...IDENTITY,
      connectionId: "connection-00000002",
      commandId: "reserve-command-0002",
      payloadHash: "reserve-hash-0002",
      nowMs: NOW,
      pendingExpiresAtMs: NOW + 10_000,
      fencingToken: 2
    });
    expect(secondState.ok).toBe(true);
    if (!secondState.ok) return;
    expect(abortPendingConnection(secondState.state, {
      commandId: "abort-valid-command-02",
      payloadHash: "abort-valid-hash-02",
      connectionId: "connection-00000002",
      fencingToken: 2,
      abortEvidenceId: "unique-abort-evidence-0001",
      abortedAtMs: NOW + 2_000,
      relayHandoff: "not_started"
    })).toMatchObject({ ok: false, code: "abort_evidence_already_used" });
  });

  it("does not mutate the input state on successful transitions", () => {
    const state = reserve();
    const before = JSON.stringify(state);
    const active = activateConnection(state, {
      commandId: "activate-immutable-command",
      payloadHash: "activate-immutable-hash",
      connectionId: IDENTITY.connectionId,
      fencingToken: 1,
      nowMs: NOW + 1_000,
      leaseExpiresAtMs: NOW + 31_000
    });
    expect(active.ok).toBe(true);
    expect(JSON.stringify(state)).toBe(before);
  });
});
