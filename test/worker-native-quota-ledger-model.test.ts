import { describe, expect, it } from "vitest";
import {
  admitQuotaSession,
  closeQuotaSession,
  createQuotaLedger,
  issueByteGrant,
  markByteGrantUncertain,
  openQuotaSession,
  quotaLedgerInvariantHolds,
  revokeQuotaSubscription,
  settleByteGrant
} from "../src/providers/worker-native/quota-ledger-model";

const NOW = 1_800_000_000_000;
const EXPIRY = NOW + 60_000;
const GRANT_LEASE = { issuedAtMs: NOW, expiresAtMs: EXPIRY, reportingCutoffAtMs: EXPIRY + 600_000 };

function openSession(state: ReturnType<typeof createQuotaLedger>, id: string) {
  const result = openQuotaSession(state, { sessionId: id, assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: NOW });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.code);
  return result.state;
}

function grant(
  state: ReturnType<typeof createQuotaLedger>,
  sessionId: string,
  grantId: string,
  sequence: number,
  requestedBytes: number
) {
  const result = issueByteGrant(state, {
    sessionId, grantId, sequence, requestedBytes, nowMs: NOW, ...GRANT_LEASE
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.code);
  return result;
}

describe("Worker-native quota ledger policy model", () => {
  it("admits a session and first grant as one idempotent transition", () => {
    const initial = createQuotaLedger("subscription-admit", 100, EXPIRY);
    const request = {
      sessionId: "admitted-session",
      assignmentId: "assignment-a",
      workerId: "worker-a",
      sourceInstanceId: "instance-a",
      measurementEpoch: "epoch-a",
      grantId: "initial-grant",
      requestedBytes: 60,
      nowMs: NOW,
      ...GRANT_LEASE
    };

    const admitted = admitQuotaSession(initial, request);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    expect(admitted.value.session).toMatchObject({
      sessionId: "admitted-session",
      status: "active",
      lastSequence: 1
    });
    expect(admitted.value.grant).toMatchObject({
      grantId: "initial-grant",
      sessionId: "admitted-session",
      sequence: 1,
      grantedBytes: 60,
      status: "open"
    });
    expect(admitted.state.reservedBytes).toBe(60);

    const retry = admitQuotaSession(admitted.state, request);
    expect(retry).toMatchObject({ ok: true });
    if (retry.ok) {
      expect(retry.state).toBe(admitted.state);
      expect(retry.value.grant).toEqual(admitted.value.grant);
    }
    expect(admitted.state.reservedBytes).toBe(60);
  });

  it("rejects an admission retry that changes identity or initial grant request", () => {
    const initial = createQuotaLedger("subscription-admit", 100, EXPIRY);
    const request = {
      sessionId: "admitted-session",
      assignmentId: "assignment-a",
      workerId: "worker-a",
      sourceInstanceId: "instance-a",
      measurementEpoch: "epoch-a",
      grantId: "initial-grant",
      requestedBytes: 60,
      nowMs: NOW,
      ...GRANT_LEASE
    };
    const admitted = admitQuotaSession(initial, request);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;

    expect(admitQuotaSession(admitted.state, {
      ...request, workerId: "worker-other"
    })).toMatchObject({ ok: false, code: "session_id_conflict" });
    expect(admitQuotaSession(admitted.state, {
      ...request, requestedBytes: 61
    })).toMatchObject({ ok: false, code: "grant_id_conflict" });
    expect(admitted.state.reservedBytes).toBe(60);
  });

  it("does not leave a session behind when the initial grant cannot be issued", () => {
    const initial = createQuotaLedger("subscription-admit", 0 + 100, EXPIRY);
    const noCapacity = {
      ...initial,
      consumedBytes: 100
    };
    const result = admitQuotaSession(noCapacity, {
      sessionId: "no-capacity-session",
      assignmentId: "assignment-a",
      workerId: "worker-a",
      sourceInstanceId: "instance-a",
      measurementEpoch: "epoch-a",
      grantId: "no-capacity-grant",
      requestedBytes: 10,
      nowMs: NOW,
      ...GRANT_LEASE
    });
    expect(result).toMatchObject({ ok: false, code: "quota_exhausted" });
    expect(result.state.sessions).toEqual({});
    expect(result.state.grants).toEqual({});
  });


  it("rejects a session retry that changes its immutable source identity", () => {
    const state = openSession(createQuotaLedger("subscription-a", 100, EXPIRY), "session-a");
    const conflict = openQuotaSession(state, {
      sessionId: "session-a",
      assignmentId: "assignment-a",
      workerId: "worker-other",
      sourceInstanceId: "instance-a",
      measurementEpoch: "epoch-a",
      nowMs: NOW
    });
    expect(conflict).toMatchObject({ ok: false, code: "session_id_conflict" });
  });

  it("reserves shared quota across multiple sessions without over-allocation", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = openSession(state, "session-b");

    const first = grant(state, "session-a", "grant-a1", 1, 70);
    state = first.state;
    const second = grant(state, "session-b", "grant-b1", 1, 70);
    state = second.state;

    expect(first.value.grantedBytes).toBe(70);
    expect(second.value.grantedBytes).toBe(30);
    expect(state.reservedBytes).toBe(100);
    expect(state.consumedBytes + state.reservedBytes).toBe(100);
    expect(quotaLedgerInvariantHolds(state)).toBe(true);

    const denied = issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-a2", sequence: 2,
      requestedBytes: 1, nowMs: NOW,
      ...GRANT_LEASE
    });
    expect(denied).toMatchObject({ ok: false, code: "session_has_unsettled_grant" });
  });

  it("settles actual bytes and releases unused reservation before another grant", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 80).state;

    const settled = settleByteGrant(state, {
      grantId: "grant-a1", reportId: "report-a1", bytesUp: 20, bytesDown: 35, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    state = settled.state;

    expect(state.consumedBytes).toBe(55);
    expect(state.grants["grant-a1"]).toMatchObject({ bytesUp: 20, bytesDown: 35, reportedBytes: 55 });
    expect(state.reports["report-a1"]).toMatchObject({ bytesUp: 20, bytesDown: 35, reportedBytes: 55 });
    expect(state.reservedBytes).toBe(0);
    const next = grant(state, "session-a", "grant-a2", 2, 80);
    expect(next.value.grantedBytes).toBe(45);
    expect(quotaLedgerInvariantHolds(next.state)).toBe(true);
  });

  it("keeps an uncertain grant reserved and accepts a valid late report", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 64).state;

    const uncertain = markByteGrantUncertain(state, "grant-a1");
    expect(uncertain.ok).toBe(true);
    if (!uncertain.ok) return;
    state = uncertain.state;

    expect(state.reservedBytes).toBe(64);
    expect(state.sessions["session-a"].status).toBe("uncertain");

    const late = settleByteGrant(state, {
      grantId: "grant-a1", reportId: "late-report-1", bytesUp: 15, bytesDown: 25, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(late.ok).toBe(true);
    if (!late.ok) return;
    state = late.state;

    expect(state.consumedBytes).toBe(40);
    expect(state.reservedBytes).toBe(0);
    expect(state.sessions["session-a"].status).toBe("closed");
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("settles an outstanding grant after subscription expiry without allowing new allocation", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-expiring", 1, 50).state;

    const expiredRetry = issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-after-expiry", sequence: 2,
      requestedBytes: 10, nowMs: EXPIRY,
      ...GRANT_LEASE
    });
    expect(expiredRetry).toMatchObject({ ok: false, code: "subscription_expired" });

    const late = settleByteGrant(state, {
      grantId: "grant-expiring", reportId: "report-after-expiry", bytesUp: 12, bytesDown: 18, observedAtMs: EXPIRY - 1_000, settledAtMs: EXPIRY + 300_000
    });
    expect(late).toMatchObject({ ok: true, state: { consumedBytes: 30, reservedBytes: 0 } });
    if (late.ok) state = late.state;
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("rejects observations after lease expiry and settlements after the reporting cutoff", () => {
    let state = createQuotaLedger("subscription-window", 100, EXPIRY);
    state = openSession(state, "session-window");
    state = grant(state, "session-window", "grant-window", 1, 50).state;

    const lateObservation = settleByteGrant(state, {
      grantId: "grant-window", reportId: "late-observation",
      bytesUp: 5, bytesDown: 5,
      observedAtMs: EXPIRY + 1, settledAtMs: EXPIRY + 2
    });
    expect(lateObservation).toMatchObject({ ok: false, code: "report_outside_lease_window" });

    const afterCutoff = settleByteGrant(state, {
      grantId: "grant-window", reportId: "after-cutoff",
      bytesUp: 5, bytesDown: 5,
      observedAtMs: EXPIRY - 1, settledAtMs: EXPIRY + 600_001
    });
    expect(afterCutoff).toMatchObject({ ok: false, code: "report_outside_lease_window" });
    expect(state.reservedBytes).toBe(50);
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("settles a delayed report after revocation while preserving revoked session state", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-revoked", 1, 50).state;
    state = revokeQuotaSubscription(state);

    const late = settleByteGrant(state, {
      grantId: "grant-revoked", reportId: "report-after-revoke", bytesUp: 10, bytesDown: 15, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(late).toMatchObject({
      ok: true,
      state: {
        status: "revoked",
        consumedBytes: 25,
        reservedBytes: 0,
        sessions: { "session-a": { status: "revoked" } }
      }
    });
    if (late.ok) state = late.state;
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("makes duplicate reports idempotent and rejects conflicting replay", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 50).state;

    const first = settleByteGrant(state, {
      grantId: "grant-a1", reportId: "report-1", bytesUp: 15, bytesDown: 20, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    state = first.state;

    const duplicate = settleByteGrant(state, {
      grantId: "grant-a1", reportId: "report-1", bytesUp: 15, bytesDown: 20, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(duplicate).toMatchObject({ ok: true });
    if (duplicate.ok) state = duplicate.state;
    expect(state.consumedBytes).toBe(35);

    const replay = settleByteGrant(state, {
      grantId: "grant-a1", reportId: "report-1", bytesUp: 15, bytesDown: 21, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(replay).toMatchObject({ ok: false, code: "report_id_conflict" });
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("rejects reports above the grant and preserves the reservation", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 25).state;

    const result = settleByteGrant(state, {
      grantId: "grant-a1", reportId: "report-too-large", bytesUp: 10, bytesDown: 16, observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(result).toMatchObject({ ok: false, code: "reported_bytes_exceed_grant" });
    expect(state.reservedBytes).toBe(25);
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("does not release an outstanding grant merely because a session closes", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 50).state;

    const closed = closeQuotaSession(state, "session-a");
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    state = closed.state;

    expect(state.sessions["session-a"].status).toBe("uncertain");
    expect(state.grants["grant-a1"].status).toBe("uncertain");
    expect(state.reservedBytes).toBe(50);
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("keeps revoked sessions terminal when a delayed close request arrives", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 30).state;
    state = revokeQuotaSubscription(state);

    const closed = closeQuotaSession(state, "session-a");
    expect(closed).toMatchObject({
      ok: true,
      state: {
        status: "revoked",
        sessions: { "session-a": { status: "revoked" } },
        grants: { "grant-a1": { status: "uncertain" } },
        reservedBytes: 30
      }
    });
    if (closed.ok) expect(closed.state).toBe(state);
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("does not create another state transition for a repeated uncertain close", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 30).state;

    const first = closeQuotaSession(state, "session-a");
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const retry = closeQuotaSession(first.state, "session-a");
    expect(retry).toMatchObject({ ok: true });
    if (retry.ok) expect(retry.state).toBe(first.state);
  });

  it("blocks new sessions and grants after expiry or revocation", () => {
    const expired = createQuotaLedger("subscription-a", 100, NOW);
    expect(openQuotaSession(expired, { sessionId: "late-session", assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: NOW }))
      .toMatchObject({ ok: false, code: "subscription_expired" });

    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    state = grant(state, "session-a", "grant-a1", 1, 30).state;
    state = revokeQuotaSubscription(state);

    expect(state.reservedBytes).toBe(30);
    expect(issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-a2", sequence: 2,
      requestedBytes: 10, nowMs: NOW,
      ...GRANT_LEASE
    })).toMatchObject({ ok: false, code: "subscription_not_active" });
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("returns an existing grant idempotently after expiry or revocation", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");
    const issued = issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-retry", sequence: 1,
      requestedBytes: 40, nowMs: NOW,
      ...GRANT_LEASE
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) return;
    state = issued.state;

    const expiredRetry = issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-retry", sequence: 1,
      requestedBytes: 40, nowMs: EXPIRY,
      ...GRANT_LEASE
    });
    expect(expiredRetry).toMatchObject({
      ok: true,
      value: { grantId: "grant-retry", grantedBytes: 40 }
    });

    state = revokeQuotaSubscription(state);
    const revokedRetry = issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-retry", sequence: 1,
      requestedBytes: 40, nowMs: NOW,
      ...GRANT_LEASE
    });
    expect(revokedRetry).toMatchObject({
      ok: true,
      value: { grantId: "grant-retry", grantedBytes: 40 }
    });

    const conflictingRetry = issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-retry", sequence: 1,
      requestedBytes: 41, nowMs: NOW,
      ...GRANT_LEASE
    });
    expect(conflictingRetry).toMatchObject({ ok: false, code: "grant_id_conflict" });
    expect(quotaLedgerInvariantHolds(state)).toBe(true);
  });

  it("rejects unsafe integer overflow in quota accounting totals", () => {
    const state = createQuotaLedger("subscription-a", Number.MAX_SAFE_INTEGER, EXPIRY);
    state.consumedBytes = Number.MAX_SAFE_INTEGER;
    state.reservedBytes = 1;
    expect(quotaLedgerInvariantHolds(state)).toBe(false);
  });

  it("enforces per-session sequence and one unsettled grant at a time", () => {
    let state = createQuotaLedger("subscription-a", 100, EXPIRY);
    state = openSession(state, "session-a");

    expect(issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-a2", sequence: 2,
      requestedBytes: 10, nowMs: NOW,
      ...GRANT_LEASE
    })).toMatchObject({ ok: false, code: "invalid_grant_sequence" });

    state = grant(state, "session-a", "grant-a1", 1, 10).state;
    expect(issueByteGrant(state, {
      sessionId: "session-a", grantId: "grant-a2", sequence: 2,
      requestedBytes: 10, nowMs: NOW,
      ...GRANT_LEASE
    })).toMatchObject({ ok: false, code: "session_has_unsettled_grant" });
  });
  it("issues an exact partial grant, replays it idempotently, and settles only actual usage", () => {
    let state = createQuotaLedger("subscription-partial", 100, EXPIRY);
    state = openSession(state, "session-partial");

    const first = grant(state, "session-partial", "grant-full", 1, 80);
    const firstSettlement = settleByteGrant(first.state, {
      grantId: "grant-full", reportId: "report-full", bytesUp: 40, bytesDown: 37,
      observedAtMs: NOW + 1_000, settledAtMs: NOW + 2_000
    });
    expect(firstSettlement.ok).toBe(true);
    if (!firstSettlement.ok) return;
    state = firstSettlement.state;

    const partial = issueByteGrant(state, {
      sessionId: "session-partial", grantId: "grant-partial", sequence: 2,
      requestedBytes: 40, nowMs: NOW, ...GRANT_LEASE
    });
    expect(partial).toMatchObject({
      ok: true,
      value: { requestedBytes: 40, grantedBytes: 23, status: "open" },
      state: { consumedBytes: 77, reservedBytes: 23 }
    });
    if (!partial.ok) return;
    expect(quotaLedgerInvariantHolds(partial.state)).toBe(true);

    const retry = issueByteGrant(partial.state, {
      sessionId: "session-partial", grantId: "grant-partial", sequence: 2,
      requestedBytes: 40, nowMs: NOW, ...GRANT_LEASE
    });
    expect(retry).toMatchObject({ ok: true, value: partial.value });
    if (retry.ok) expect(retry.state).toBe(partial.state);
    expect(partial.state.reservedBytes).toBe(23);

    const conflict = issueByteGrant(partial.state, {
      sessionId: "session-partial", grantId: "grant-partial", sequence: 2,
      requestedBytes: 41, nowMs: NOW, ...GRANT_LEASE
    });
    expect(conflict).toMatchObject({ ok: false, code: "grant_id_conflict" });
    expect(conflict.state).toBe(partial.state);

    const settled = settleByteGrant(partial.state, {
      grantId: "grant-partial", reportId: "report-partial",
      bytesUp: 3, bytesDown: 5, observedAtMs: NOW + 3_000, settledAtMs: NOW + 4_000
    });
    expect(settled).toMatchObject({
      ok: true,
      state: { consumedBytes: 85, reservedBytes: 0 },
      value: { grantedBytes: 23, reportedBytes: 8, status: "settled" }
    });
    if (settled.ok) expect(quotaLedgerInvariantHolds(settled.state)).toBe(true);
  });

  it("rejects zero availability and corrupt negative accounting without mutation", () => {
    const initial = createQuotaLedger("subscription-no-capacity", 100, EXPIRY);
    const sessionState = openSession(initial, "session-no-capacity");
    const exhausted = { ...sessionState, consumedBytes: 100 };
    const noGrant = issueByteGrant(exhausted, {
      sessionId: "session-no-capacity", grantId: "grant-zero", sequence: 1,
      requestedBytes: 10, nowMs: NOW, ...GRANT_LEASE
    });
    expect(noGrant).toMatchObject({ ok: false, code: "quota_exhausted" });
    expect(noGrant.state).toBe(exhausted);
    expect(noGrant.state.grants).toEqual({});

    for (const corrupt of [
      { ...sessionState, reservedBytes: -1 },
      { ...sessionState, consumedBytes: -1 },
      { ...sessionState, consumedBytes: 101 }
    ]) {
      const rejected = issueByteGrant(corrupt, {
        sessionId: "session-no-capacity", grantId: "grant-corrupt", sequence: 1,
        requestedBytes: 10, nowMs: NOW, ...GRANT_LEASE
      });
      expect(rejected).toMatchObject({ ok: false, code: "quota_invariant_violation" });
      expect(rejected.state).toBe(corrupt);
      expect(rejected.state.grants).toEqual({});
    }
  });

});
