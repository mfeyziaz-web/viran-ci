import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isQuotaLedgerSnapshot, parseQuotaOutboxPayload, type QuotaLedgerDO } from "../src/providers/worker-native/quota-ledger-do";

type QuotaTestEnv = {
  QUOTA_LEDGER: DurableObjectNamespace<QuotaLedgerDO>;
};
const quotaEnv = env as typeof env & QuotaTestEnv;
let testSequence = 0;
const TEST_NOW = Date.now();
const GRANT_LEASE = {
  issuedAtMs: TEST_NOW - 60_000,
  expiresAtMs: TEST_NOW + 86_400_000,
  reportingCutoffAtMs: TEST_NOW + 87_000_000
};

function newStub() {
  testSequence += 1;
  const id = quotaEnv.QUOTA_LEDGER.idFromName(`quota-ledger-test-${testSequence}`);
  return quotaEnv.QUOTA_LEDGER.get(id);
}

describe("SQLite-backed quota ledger Durable Object adapter", () => {
  it("commits session admission and its first grant atomically and idempotently", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-admit", 100, 1_900_000_000_000);
    const request = {
      sessionId: "admitted-session",
      assignmentId: "assignment-a",
      workerId: "worker-a",
      sourceInstanceId: "instance-a",
      measurementEpoch: "epoch-a",
      grantId: "initial-grant",
      requestedBytes: 60,
      nowMs: Date.now(),
      ...GRANT_LEASE
    };

    const first = await stub.admitSession(request);
    expect(first).toMatchObject({
      ok: true,
      value: {
        session: { sessionId: "admitted-session", status: "active", lastSequence: 1 },
        grant: { grantId: "initial-grant", sequence: 1, grantedBytes: 60, status: "open" }
      }
    });
    const outboxAfterFirst = await stub.getPendingOutbox();
    const retry = await stub.admitSession(request);
    expect(retry).toEqual(first);
    expect((await stub.getState())?.reservedBytes).toBe(60);
    expect(await stub.getPendingOutbox()).toHaveLength(outboxAfterFirst.length);
  });

  it("does not persist a partial session when initial grant admission fails", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-no-capacity", 100, 1_900_000_000_000);
    await stub.openSession({
      sessionId: "existing-session",
      assignmentId: "assignment-existing",
      workerId: "worker-existing",
      sourceInstanceId: "instance-existing",
      measurementEpoch: "epoch-existing",
      nowMs: Date.now()
    });
    await stub.issueGrant({
      sessionId: "existing-session",
      grantId: "existing-grant",
      sequence: 1,
      requestedBytes: 100,
      nowMs: Date.now(),
      ...GRANT_LEASE
    });

    const result = await stub.admitSession({
      sessionId: "must-not-persist",
      assignmentId: "assignment-new",
      workerId: "worker-new",
      sourceInstanceId: "instance-new",
      measurementEpoch: "epoch-new",
      grantId: "new-grant",
      requestedBytes: 10,
      nowMs: Date.now(),
      ...GRANT_LEASE
    });
    expect(result).toMatchObject({ ok: false, code: "quota_exhausted" });
    const finalState = await stub.getState();
    expect(finalState?.reservedBytes).toBe(100);
    expect(finalState?.sessions["must-not-persist"]).toBeUndefined();
    expect(finalState?.grants["new-grant"]).toBeUndefined();
  });


  it("persists the ledger snapshot in SQLite and reads it back", async () => {
    const stub = newStub();
    const created = await stub.createLedger("subscription-a", 128, 1_900_000_000_000);
    expect(created.limitBytes).toBe(128);
    expect(await stub.getState()).toMatchObject({
      limitBytes: 128,
      consumedBytes: 0,
      reservedBytes: 0,
      status: "active"
    });
  });

  it("serializes concurrent grant requests against one shared quota", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);
    await stub.openSession({ sessionId: "session-a", assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now() });
    await stub.openSession({ sessionId: "session-b", assignmentId: "assignment-b", workerId: "worker-b", sourceInstanceId: "instance-b", measurementEpoch: "epoch-b", nowMs: Date.now() });

    const results = await Promise.all([
      stub.issueGrant({
        sessionId: "session-a", grantId: "grant-a", sequence: 1,
        requestedBytes: 70, nowMs: Date.now(),
      ...GRANT_LEASE
      }),
      stub.issueGrant({
        sessionId: "session-b", grantId: "grant-b", sequence: 1,
        requestedBytes: 70, nowMs: Date.now(),
      ...GRANT_LEASE
      })
    ]);

    expect(results.every(result => result.ok)).toBe(true);
    const state = await stub.getState();
    expect(state?.reservedBytes).toBe(100);
    expect(state?.consumedBytes).toBe(0);
    expect(state!.consumedBytes + state!.reservedBytes).toBeLessThanOrEqual(100);
  });

  it("keeps uncertain grants reserved and reconciles a late usage report", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);
    await stub.openSession({ sessionId: "session-a", assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now() });
    await stub.issueGrant({
      sessionId: "session-a", grantId: "grant-a", sequence: 1,
      requestedBytes: 64, nowMs: Date.now(),
      ...GRANT_LEASE
    });

    await stub.markGrantUncertain("grant-a");
    expect((await stub.getState())?.reservedBytes).toBe(64);
    const settled = await stub.settleGrant({
      grantId: "grant-a", reportId: "late-report-a", bytesUp: 15, bytesDown: 25, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    });
    expect(settled.ok).toBe(true);
    expect(await stub.getState()).toMatchObject({ consumedBytes: 40, reservedBytes: 0 });
  });

  it("settles late usage reports after expiry and revocation without reopening allocation", async () => {
    const expiredStub = newStub();
    await expiredStub.createLedger("subscription-expired", 100, 1_900_000_000_000);
    await expiredStub.openSession({
      sessionId: "expired-session", assignmentId: "assignment-expired", workerId: "worker-a",
      sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now()
    });
    await expiredStub.issueGrant({
      sessionId: "expired-session", grantId: "expired-grant", sequence: 1,
      requestedBytes: 50, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    expect(await expiredStub.issueGrant({
      sessionId: "expired-session", grantId: "expired-grant-next", sequence: 2,
      requestedBytes: 10, nowMs: 1_900_000_000_000,
      ...GRANT_LEASE
    })).toMatchObject({ ok: false, code: "subscription_expired" });
    expect(await expiredStub.settleGrant({
      grantId: "expired-grant", reportId: "expired-late-report", bytesUp: 12, bytesDown: 18, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    })).toMatchObject({ ok: true });
    expect(await expiredStub.getState()).toMatchObject({ consumedBytes: 30, reservedBytes: 0 });

    const revokedStub = newStub();
    await revokedStub.createLedger("subscription-revoked", 100, 1_900_000_000_000);
    await revokedStub.openSession({
      sessionId: "revoked-session", assignmentId: "assignment-revoked", workerId: "worker-b",
      sourceInstanceId: "instance-b", measurementEpoch: "epoch-b", nowMs: Date.now(),
      ...GRANT_LEASE
    });
    await revokedStub.issueGrant({
      sessionId: "revoked-session", grantId: "revoked-grant", sequence: 1,
      requestedBytes: 50, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    await revokedStub.revoke();
    expect(await revokedStub.issueGrant({
      sessionId: "revoked-session", grantId: "revoked-grant-next", sequence: 2,
      requestedBytes: 10, nowMs: Date.now(),
      ...GRANT_LEASE
    })).toMatchObject({ ok: false, code: "subscription_not_active" });
    expect(await revokedStub.settleGrant({
      grantId: "revoked-grant", reportId: "revoked-late-report", bytesUp: 10, bytesDown: 15, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    })).toMatchObject({ ok: true });
    expect(await revokedStub.getState()).toMatchObject({
      status: "revoked",
      consumedBytes: 25,
      reservedBytes: 0,
      sessions: { "revoked-session": { status: "revoked" } }
    });
  });

  it("makes repeated usage reports idempotent across persisted calls", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);
    await stub.openSession({ sessionId: "session-a", assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now() });
    await stub.issueGrant({
      sessionId: "session-a", grantId: "grant-a", sequence: 1,
      requestedBytes: 50, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    const report = {
      grantId: "grant-a", reportId: "report-a", bytesUp: 15, bytesDown: 20,
      observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    };
    expect((await stub.settleGrant(report)).ok).toBe(true);
    expect((await stub.settleGrant(report)).ok).toBe(true);
    expect((await stub.getState())?.consumedBytes).toBe(35);
  });

  it("migrates a valid legacy JSON snapshot into normalized SQLite tables", async () => {
    const stub = newStub();
    const legacyState = {
      limitBytes: 256,
      consumedBytes: 5,
      reservedBytes: 8,
      expiresAtMs: 1_900_000_000_000,
      status: "active",
      sessions: {
        "legacy-session": {
          sessionId: "legacy-session",
          status: "active",
          lastSequence: 2
        }
      },
      grants: {
        "legacy-settled-grant": {
          grantId: "legacy-settled-grant",
          sessionId: "legacy-session",
          sequence: 1,
          requestedBytes: 5,
          grantedBytes: 5,
          status: "settled",
          reportedBytes: 5,
          reportId: "legacy-report"
        },
        "legacy-open-grant": {
          grantId: "legacy-open-grant",
          sessionId: "legacy-session",
          sequence: 2,
          requestedBytes: 8,
          grantedBytes: 8,
          status: "open",
          reportedBytes: null,
          reportId: null
        }
      },
      reports: {
        "legacy-report": {
          reportId: "legacy-report",
          grantId: "legacy-settled-grant",
          reportedBytes: 5
        }
      }
    };

    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(`
        CREATE TABLE quota_ledger_state (
          singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
          state_json TEXT NOT NULL
        )
      `);
      state.storage.sql.exec(
        "INSERT INTO quota_ledger_state (singleton_id, state_json) VALUES (1, ?)",
        JSON.stringify(legacyState)
      );
    });

    await evictDurableObject(stub);

    expect(await stub.getState()).toMatchObject({
      subscriptionId: null,
      limitBytes: 256,
      consumedBytes: 5,
      reservedBytes: 8,
      sessions: {
        "legacy-session": {
          assignmentId: null,
          workerId: null,
          sourceInstanceId: null,
          measurementEpoch: null,
          lastSequence: 2
        }
      },
      grants: {
        "legacy-settled-grant": {
          bytesUp: null,
          bytesDown: null,
          reportedBytes: 5
        },
        "legacy-open-grant": {
          bytesUp: null,
          bytesDown: null,
          status: "open"
        }
      },
      reports: {
        "legacy-report": {
          bytesUp: null,
          bytesDown: null,
          reportedBytes: 5
        }
      }
    });
    const migrationState = await runInDurableObject(stub, async (_instance, state) => ({
      legacyTableCount: state.storage.sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quota_ledger_state'"
      ).toArray().length,
      ledgerRows: state.storage.sql.exec(
        "SELECT subscription_id, limit_bytes, consumed_bytes, reserved_bytes FROM quota_ledger"
      ).toArray()
    }));
    expect(migrationState.legacyTableCount).toBe(0);
    expect(migrationState.ledgerRows).toEqual([{
      subscription_id: null,
      limit_bytes: 256,
      consumed_bytes: 5,
      reserved_bytes: 8
    }]);
    expect(await stub.getPendingOutbox()).toHaveLength(1);
  });

  it("uses globally distinct outbox event IDs across independent ledger Durable Objects", async () => {
    const first = newStub();
    const second = newStub();
    await first.createLedger("subscription-one", 128, 1_900_000_000_000);
    await second.createLedger("subscription-two", 128, 1_900_000_000_000);

    const [firstEvent] = await first.getPendingOutbox();
    const [secondEvent] = await second.getPendingOutbox();
    expect(firstEvent?.payload.schemaVersion).toBe(2);
    expect(secondEvent?.payload.schemaVersion).toBe(2);
    if (firstEvent?.payload.schemaVersion !== 2 || secondEvent?.payload.schemaVersion !== 2) {
      throw new Error("versioned_quota_outbox_event_expected");
    }
    expect(firstEvent.payload.detail.eventId).not.toBe(secondEvent.payload.detail.eventId);
    expect(firstEvent.payload.detail.eventId).toMatch(/:quota-ledger:1:ledger:subscription-one$/);
    expect(secondEvent.payload.detail.eventId).toMatch(/:quota-ledger:1:ledger:subscription-two$/);
  });

  it("writes versioned outbox payloads and acknowledges delivery idempotently", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 128, 1_900_000_000_000);

    const [event] = await stub.getPendingOutbox();
    expect(event.payload).toMatchObject({
      schemaVersion: 2,
      revision: 1,
      limitBytes: 128,
      consumedBytes: 0,
      reservedBytes: 0,
      status: "active",
      detail: {
        schemaVersion: 2,
        eventType: "ledger.created",
        subscriptionId: "subscription-a",
        sessionId: null,
        grantId: null,
        grantSequence: null,
        batchSequence: null
      }
    });
    if (event.payload.schemaVersion !== 2) throw new Error("versioned_quota_outbox_event_expected");
    expect(event.payload.detail.eventId).toMatch(/:quota-ledger:1:ledger:subscription-a$/);
    expect(await stub.markOutboxDelivered(event.eventId, 1_800_000_000_000)).toBe(true);
    expect(await stub.markOutboxDelivered(event.eventId, 1_800_000_000_001)).toBe(false);
    expect(await stub.getPendingOutbox()).toHaveLength(0);
  });

  it("emits ordered, replayable grant and settlement events with versioned batch mapping", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-events", 100, 1_900_000_000_000);
    await stub.admitSession({
      sessionId: "event-session",
      assignmentId: "event-assignment",
      workerId: "event-worker",
      sourceInstanceId: "event-instance",
      measurementEpoch: "event-epoch",
      grantId: "event-grant",
      requestedBytes: 80,
      nowMs: Date.now(),
      ...GRANT_LEASE
    });

    const afterAdmission = await stub.getPendingOutbox();
    const admissionEvent = afterAdmission[afterAdmission.length - 1];
    expect(admissionEvent?.payload).toMatchObject({
      schemaVersion: 2,
      detail: {
        eventType: "session.admitted",
        subscriptionId: "subscription-events",
        sessionId: "event-session",
        assignmentId: "event-assignment",
        workerId: "event-worker",
        sourceInstanceId: "event-instance",
        measurementEpoch: "event-epoch",
        grantId: "event-grant",
        grantSequence: 1,
        batchSequence: 0,
        requestedBytes: 80,
        grantedBytes: 80,
        settledBytes: null,
        grantStatus: "open",
        sessionStatus: "active"
      }
    });
    if (admissionEvent?.payload.schemaVersion !== 2) throw new Error("versioned_quota_outbox_event_expected");
    expect(admissionEvent.payload.detail.eventId).toMatch(/:quota-ledger:2:grant:event-grant$/);

    const settled = await stub.settleGrant({
      grantId: "event-grant", reportId: "event-report", bytesUp: 17, bytesDown: 23, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    });
    expect(settled.ok).toBe(true);
    const pending = await stub.getPendingOutbox();
    const settlementEvent = pending[pending.length - 1];
    expect(settlementEvent?.payload).toMatchObject({
      schemaVersion: 2,
      revision: 3,
      detail: {
        issuedAtMs: GRANT_LEASE.issuedAtMs,
        expiresAtMs: GRANT_LEASE.expiresAtMs,
        reportingCutoffAtMs: GRANT_LEASE.reportingCutoffAtMs,
        observedAtMs: GRANT_LEASE.issuedAtMs + 1_000,
        settledAtMs: expect.any(Number),
        eventType: "grant.settled",
        sessionId: "event-session",
        grantId: "event-grant",
        reportId: "event-report",
        grantSequence: 1,
        batchSequence: 0,
        requestedBytes: 80,
        grantedBytes: 80,
        settledBytes: 40,
        bytesUp: 17,
        bytesDown: 23,
        grantStatus: "settled"
      }
    });
    expect(pending.map(item => item.eventId)).toEqual([1, 2, 3]);
    expect(await stub.settleGrant({
      grantId: "event-grant", reportId: "event-report", bytesUp: 17, bytesDown: 23, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    })).toMatchObject({ ok: true });
    expect(await stub.getPendingOutbox()).toHaveLength(3);

    // Acknowledgement is idempotent; callers must do this only after the
    // downstream D1 transaction has committed successfully.
    expect(await stub.markOutboxDelivered(settlementEvent!.eventId, 1_800_000_000_100)).toBe(true);
    expect(await stub.markOutboxDelivered(settlementEvent!.eventId, 1_800_000_000_101)).toBe(false);
    expect((await stub.getPendingOutbox()).map(item => item.eventId)).toEqual([1, 2]);
  });

  it("emits one durable uncertainty event per open grant when closing a session", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-close-multi", 100, 1_900_000_000_000);
    await stub.openSession({
      sessionId: "multi-close-session", assignmentId: "assignment-close", workerId: "worker-close",
      sourceInstanceId: "instance-close", measurementEpoch: "epoch-close", nowMs: Date.now()
    });
    await stub.issueGrant({
      sessionId: "multi-close-session", grantId: "close-grant-one", sequence: 1,
      requestedBytes: 20, nowMs: Date.now(), ...GRANT_LEASE
    });

    // Reproduce a valid legacy/multi-open state that the current allocator
    // would not create, so the close transition proves it handles every row.
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE quota_ledger SET reserved_bytes = 50 WHERE singleton_id = 1"
      );
      state.storage.sql.exec(
        "UPDATE quota_sessions SET last_sequence = 2 WHERE session_id = 'multi-close-session'"
      );
      state.storage.sql.exec(
        `INSERT INTO quota_byte_grants
           (grant_id, session_id, sequence, requested_bytes, granted_bytes, status, reported_bytes,
            report_id, bytes_up, bytes_down, issued_at_ms, expires_at_ms, reporting_cutoff_at_ms)
         VALUES ('close-grant-two', 'multi-close-session', 2, 30, 30, 'open', NULL,
                 NULL, NULL, NULL, ?, ?, ?)`,
        GRANT_LEASE.issuedAtMs, GRANT_LEASE.expiresAtMs, GRANT_LEASE.reportingCutoffAtMs
      );
    });

    const closed = await stub.closeSession("multi-close-session");
    expect(closed).toMatchObject({ ok: true, value: { status: "uncertain" } });
    expect(await stub.getState()).toMatchObject({
      reservedBytes: 50,
      grants: {
        "close-grant-one": { status: "uncertain" },
        "close-grant-two": { status: "uncertain" }
      }
    });

    const pending = await stub.getPendingOutbox();
    const events = pending.slice(-3);
    expect(events.map(item => item.eventType)).toEqual([
      "grant.uncertain", "grant.uncertain", "session.closed"
    ]);
    const grantIds = events.slice(0, 2).map(item =>
      item.payload.schemaVersion === 2 ? item.payload.detail.grantId : null
    );
    expect(new Set(grantIds)).toEqual(new Set(["close-grant-one", "close-grant-two"]));
    expect(new Set(events.map(item => item.eventId)).size).toBe(3);
    expect(events.every(item => item.payload.schemaVersion === 2 && item.payload.revision === 4)).toBe(true);
    expect(events[2].payload).toMatchObject({
      schemaVersion: 2,
      detail: {
        eventType: "session.closed",
        sessionId: "multi-close-session",
        grantId: null,
        sessionStatus: "uncertain"
      }
    });
  });

  it("emits per-grant uncertainty events before the aggregate subscription revoke event", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-revoke-multi", 100, 1_900_000_000_000);
    await stub.openSession({
      sessionId: "revoke-session-one", assignmentId: "assignment-one", workerId: "worker-one",
      sourceInstanceId: "instance-one", measurementEpoch: "epoch-one", nowMs: Date.now()
    });
    await stub.openSession({
      sessionId: "revoke-session-two", assignmentId: "assignment-two", workerId: "worker-two",
      sourceInstanceId: "instance-two", measurementEpoch: "epoch-two", nowMs: Date.now()
    });
    await stub.issueGrant({
      sessionId: "revoke-session-one", grantId: "revoke-grant-one", sequence: 1,
      requestedBytes: 20, nowMs: Date.now(), ...GRANT_LEASE
    });
    await stub.issueGrant({
      sessionId: "revoke-session-two", grantId: "revoke-grant-two", sequence: 1,
      requestedBytes: 30, nowMs: Date.now(), ...GRANT_LEASE
    });

    await stub.revoke();
    expect(await stub.getState()).toMatchObject({
      status: "revoked",
      reservedBytes: 50,
      grants: {
        "revoke-grant-one": { status: "uncertain" },
        "revoke-grant-two": { status: "uncertain" }
      }
    });
    const pending = await stub.getPendingOutbox();
    const events = pending.slice(-3);
    expect(events.map(item => item.eventType)).toEqual([
      "grant.uncertain", "grant.uncertain", "ledger.revoked"
    ]);
    const grantIds = events.slice(0, 2).map(item =>
      item.payload.schemaVersion === 2 ? item.payload.detail.grantId : null
    );
    expect(new Set(grantIds)).toEqual(new Set(["revoke-grant-one", "revoke-grant-two"]));
    expect(new Set(events.map(item => item.eventId)).size).toBe(3);
    expect(events.every(item => item.payload.schemaVersion === 2 && item.payload.revision === 6)).toBe(true);
    expect(events[2].payload).toMatchObject({
      schemaVersion: 2,
      detail: {
        eventType: "ledger.revoked",
        subscriptionId: "subscription-revoke-multi",
        sessionId: null,
        grantId: null
      }
    });
  });

  it("rolls back quota state when its corresponding outbox event cannot be appended", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-rollback", 100, 1_900_000_000_000);
    const result = await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(`
        CREATE TRIGGER reject_quota_outbox_insert
        BEFORE INSERT ON quota_outbox
        BEGIN
          SELECT RAISE(ABORT, 'outbox_write_rejected');
        END
      `);
      let failure: string | null = null;
      try {
        await (instance as QuotaLedgerDO).admitSession({
          sessionId: "rollback-session",
          assignmentId: "rollback-assignment",
          workerId: "rollback-worker",
          sourceInstanceId: "rollback-instance",
          measurementEpoch: "rollback-epoch",
          grantId: "rollback-grant",
          requestedBytes: 40,
          nowMs: Date.now(),
      ...GRANT_LEASE
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      const sessionCount = state.storage.sql.exec(
        "SELECT session_id FROM quota_sessions WHERE session_id = 'rollback-session'"
      ).toArray().length;
      const grantCount = state.storage.sql.exec(
        "SELECT grant_id FROM quota_byte_grants WHERE grant_id = 'rollback-grant'"
      ).toArray().length;
      const ledger = state.storage.sql.exec<{ reserved_bytes: number }>(
        "SELECT reserved_bytes FROM quota_ledger WHERE singleton_id = 1"
      ).toArray()[0];
      return { failure, sessionCount, grantCount, reservedBytes: ledger?.reserved_bytes };
    });

    expect(result.failure).toContain("outbox_write_rejected");
    expect(result.sessionCount).toBe(0);
    expect(result.grantCount).toBe(0);
    expect(result.reservedBytes).toBe(0);
  });

  it("recovers pending outbox events and delivery acknowledgements after DO eviction", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 128, 1_900_000_000_000);

    const [beforeEviction] = await stub.getPendingOutbox();
    expect(beforeEviction).toBeDefined();
    await evictDurableObject(stub);

    const [afterEviction] = await stub.getPendingOutbox();
    expect(afterEviction).toMatchObject({
      eventId: beforeEviction.eventId,
      eventType: "ledger.created",
      payload: beforeEviction.payload,
      deliveredAtMs: null
    });

    expect(await stub.markOutboxDelivered(afterEviction.eventId, 1_800_000_000_000)).toBe(true);
    await evictDurableObject(stub);
    expect(await stub.getPendingOutbox()).toHaveLength(0);
    expect(await stub.markOutboxDelivered(afterEviction.eventId, 1_800_000_000_001)).toBe(false);
  });

  it("restores normalized ledger, session, grant, report, and Outbox state after DO eviction", async () => {
    const stub = newStub();
    const issuedAtMs = Date.now();
    const expiresAtMs = issuedAtMs + 86_400_000;
    const reportingCutoffAtMs = expiresAtMs + 600_000;

    await stub.createLedger("subscription-restart-state", 128, expiresAtMs);
    await stub.openSession({
      sessionId: "restart-session",
      assignmentId: "restart-assignment",
      workerId: "restart-worker",
      sourceInstanceId: "restart-instance",
      measurementEpoch: "restart-epoch",
      nowMs: issuedAtMs
    });
    await stub.issueGrant({
      sessionId: "restart-session",
      grantId: "restart-grant",
      sequence: 1,
      requestedBytes: 80,
      nowMs: issuedAtMs + 1,
      issuedAtMs,
      expiresAtMs,
      reportingCutoffAtMs
    });
    await expect(stub.settleGrant({
      grantId: "restart-grant",
      reportId: "restart-report",
      bytesUp: 15,
      bytesDown: 20,
      observedAtMs: issuedAtMs + 2
    })).resolves.toMatchObject({ ok: true });

    const beforeEviction = await stub.getState();
    const outboxBeforeEviction = await stub.getPendingOutbox();
    expect(beforeEviction).toMatchObject({
      subscriptionId: "subscription-restart-state",
      limitBytes: 128,
      consumedBytes: 35,
      reservedBytes: 0,
      sessions: {
        "restart-session": {
          assignmentId: "restart-assignment",
          workerId: "restart-worker",
          sourceInstanceId: "restart-instance",
          measurementEpoch: "restart-epoch",
          status: "active",
          lastSequence: 1
        }
      },
      grants: {
        "restart-grant": {
          sessionId: "restart-session",
          sequence: 1,
          requestedBytes: 80,
          grantedBytes: 80,
          status: "settled",
          reportedBytes: 35,
          reportId: "restart-report",
          bytesUp: 15,
          bytesDown: 20,
          issuedAtMs,
          expiresAtMs,
          reportingCutoffAtMs
        }
      },
      reports: {
        "restart-report": {
          grantId: "restart-grant",
          reportedBytes: 35,
          bytesUp: 15,
          bytesDown: 20,
          observedAtMs: issuedAtMs + 2
        }
      }
    });
    expect(outboxBeforeEviction.map(event => event.eventType)).toEqual([
      "ledger.created", "session.opened", "grant.issued", "grant.settled"
    ]);

    await evictDurableObject(stub);

    expect(await stub.getState()).toEqual(beforeEviction);
    const afterEviction = await stub.getPendingOutbox();
    expect(afterEviction).toEqual(outboxBeforeEviction);

    const settlementEvent = afterEviction.find(event => event.eventType === "grant.settled");
    expect(settlementEvent).toBeDefined();
    expect(await stub.markOutboxDelivered(settlementEvent!.eventId, Date.now())).toBe(true);
    await evictDurableObject(stub);

    const afterAckAndEviction = await stub.getPendingOutbox();
    expect(afterAckAndEviction.map(event => event.eventId)).toEqual(
      outboxBeforeEviction
        .filter(event => event.eventType !== "grant.settled")
        .map(event => event.eventId)
    );
    expect(await stub.getState()).toEqual(beforeEviction);
  });

  it("decodes legacy unversioned outbox payloads as schema version zero", () => {
    const legacy = JSON.stringify({
      revision: 4,
      limitBytes: 256,
      consumedBytes: 32,
      reservedBytes: 64,
      status: "active"
    });
    expect(parseQuotaOutboxPayload(legacy)).toEqual({
      schemaVersion: 0,
      revision: 4,
      limitBytes: 256,
      consumedBytes: 32,
      reservedBytes: 64,
      status: "active"
    });
  });

  it.each([
    "{",
    "null",
    JSON.stringify({ schemaVersion: 2, revision: 1, limitBytes: 100, consumedBytes: 0, reservedBytes: 0, status: "active" }),
    JSON.stringify({ schemaVersion: 1, revision: 0, limitBytes: 100, consumedBytes: 0, reservedBytes: 0, status: "active" }),
    JSON.stringify({ schemaVersion: 1, revision: 1, limitBytes: 100, consumedBytes: 80, reservedBytes: 30, status: "active" }),
    JSON.stringify({ schemaVersion: 1, revision: 1, limitBytes: 100, consumedBytes: 0, reservedBytes: -1, status: "active" }),
    JSON.stringify({ schemaVersion: 1, revision: 1, limitBytes: 100, consumedBytes: 0, reservedBytes: 0, status: "unknown" })
  ])("rejects malformed or unsupported outbox payloads", payload => {
    expect(() => parseQuotaOutboxPayload(payload)).toThrow("quota_outbox_payload_invalid");
  });

  it("fails closed when a persisted outbox row contains malformed JSON", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);

    const result = await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO quota_outbox (event_type, payload_json, created_at_ms) VALUES ('ledger.corrupt', '{', 1)"
      );
      let errorMessage: string | null = null;
      try {
        await (instance as QuotaLedgerDO).getPendingOutbox();
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }

      // Inspect persistence inside the same DO invocation. Calling getPendingOutbox
      // again through the external stub would surface the same expected rejection
      // as an uncaught remote-DO exception in the Vitest harness.
      const pendingRows = state.storage.sql
        .exec(
          "SELECT event_id FROM quota_outbox WHERE delivered_at_ms IS NULL AND event_type = 'ledger.corrupt'"
        )
        .toArray();
      return { errorMessage, pendingCount: pendingRows.length };
    });

    expect(result.errorMessage).toBe("quota_outbox_payload_invalid");
    expect(result.pendingCount).toBe(1);
  });

  it("fails closed when the outbox column event type disagrees with its versioned payload", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);

    const result = await runInDurableObject(stub, async (instance, state) => {
      state.storage.sql.exec(
        "UPDATE quota_outbox SET event_type = 'grant.forged' WHERE event_id = 1"
      );
      let errorMessage: string | null = null;
      try {
        await (instance as QuotaLedgerDO).getPendingOutbox();
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
      }
      return { errorMessage };
    });

    expect(result.errorMessage).toBe("quota_outbox_event_type_mismatch");
  });

  // Exercise the pure validator directly; remote DO exceptions are surfaced as runtime unhandled errors by the harness.
  it("rejects malformed normalized SQLite state during structural validation", () => {
    const malformed = {
      limitBytes: 100,
      consumedBytes: 0,
      reservedBytes: 40,
      expiresAtMs: 1_900_000_000_000,
      status: "active",
      sessions: {
        "session-a": { sessionId: "session-a", status: "active", lastSequence: 1 }
      },
      grants: {
        "grant-a": {
          grantId: "grant-a", sessionId: "missing-session", sequence: 1,
          requestedBytes: 40, grantedBytes: 40, status: "open",
          reportedBytes: null, reportId: null
        }
      },
      reports: {}
    };
    expect(isQuotaLedgerSnapshot(malformed)).toBe(false);
  });

  it("rejects malformed persisted SQLite rows through the actual readState path", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);

    const errorMessage = await runInDurableObject(stub, async (instance, state) => {
      // Deliberately create a structurally inconsistent row that SQLite permits:
      // the grant references a session that does not exist.
      state.storage.sql.exec(
        "UPDATE quota_ledger SET reserved_bytes = 40 WHERE singleton_id = 1"
      );
      state.storage.sql.exec(
        `INSERT INTO quota_byte_grants
           (grant_id, session_id, sequence, requested_bytes, granted_bytes, status, reported_bytes, report_id)
         VALUES ('orphan-grant', 'missing-session', 1, 40, 40, 'open', NULL, NULL)`
      );

      try {
        await (instance as QuotaLedgerDO).getState();
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });

    expect(errorMessage).toBe("quota_ledger_storage_state_invalid");
  });

  it("rejects an outbox event whose correlation identity claims another Durable Object", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-forged-event", 100, 1_900_000_000_000);

    const result = await runInDurableObject(stub, async (instance, state) => {
      const row = state.storage.sql.exec<{ payload_json: string }>(
        "SELECT payload_json FROM quota_outbox WHERE event_id = 1"
      ).toArray()[0];
      if (!row) throw new Error("quota_outbox_test_row_missing");
      const payload = JSON.parse(row.payload_json) as {
        detail: { eventId: string };
      };
      payload.detail.eventId = `forged-do-id:quota-ledger:1:ledger:subscription-forged-event`;
      state.storage.sql.exec(
        "UPDATE quota_outbox SET payload_json = ? WHERE event_id = 1",
        JSON.stringify(payload)
      );
      try {
        await (instance as QuotaLedgerDO).getPendingOutbox();
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    });

    expect(result).toBe("quota_outbox_event_identity_mismatch");
  });

  it("updates only changed entities while preserving prior session and grant rows", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 200, 1_900_000_000_000);
    await stub.openSession({ sessionId: "session-a", assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now() });
    await stub.openSession({ sessionId: "session-b", assignmentId: "assignment-b", workerId: "worker-b", sourceInstanceId: "instance-b", measurementEpoch: "epoch-b", nowMs: Date.now() });
    await stub.issueGrant({
      sessionId: "session-a", grantId: "grant-a", sequence: 1,
      requestedBytes: 60, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    await stub.issueGrant({
      sessionId: "session-b", grantId: "grant-b", sequence: 1,
      requestedBytes: 70, nowMs: Date.now(),
      ...GRANT_LEASE
    });

    const settled = await stub.settleGrant({
      grantId: "grant-a", reportId: "report-a", bytesUp: 20, bytesDown: 25, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    });
    expect(settled.ok).toBe(true);
    expect(await stub.getState()).toMatchObject({
      consumedBytes: 45,
      reservedBytes: 70,
      sessions: {
        "session-a": { status: "active", lastSequence: 1 },
        "session-b": { status: "active", lastSequence: 1 }
      },
      grants: {
        "grant-a": { status: "settled", bytesUp: 20, bytesDown: 25, reportId: "report-a" },
        "grant-b": { status: "open", reportedBytes: null, reportId: null }
      }
    });
  });

  it("preserves revoked sessions and makes repeated uncertain closes idempotent", async () => {
    const uncertainStub = newStub();
    await uncertainStub.createLedger("subscription-a", 100, 1_900_000_000_000);
    await uncertainStub.openSession({
      sessionId: "session-a", assignmentId: "assignment-a", workerId: "worker-a",
      sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now()
    });
    await uncertainStub.issueGrant({
      sessionId: "session-a", grantId: "grant-a", sequence: 1,
      requestedBytes: 30, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    const firstClose = await uncertainStub.closeSession("session-a");
    expect(firstClose).toMatchObject({ ok: true, value: { status: "uncertain" } });
    const pendingAfterFirstClose = await uncertainStub.getPendingOutbox();
    const retryClose = await uncertainStub.closeSession("session-a");
    expect(retryClose).toMatchObject({ ok: true, value: { status: "uncertain" } });
    expect(await uncertainStub.getPendingOutbox()).toHaveLength(pendingAfterFirstClose.length);

    const revokedStub = newStub();
    await revokedStub.createLedger("subscription-b", 100, 1_900_000_000_000);
    await revokedStub.openSession({
      sessionId: "session-b", assignmentId: "assignment-b", workerId: "worker-b",
      sourceInstanceId: "instance-b", measurementEpoch: "epoch-b", nowMs: Date.now()
    });
    await revokedStub.issueGrant({
      sessionId: "session-b", grantId: "grant-b", sequence: 1,
      requestedBytes: 30, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    await revokedStub.revoke();
    const pendingAfterRevoke = await revokedStub.getPendingOutbox();
    const delayedClose = await revokedStub.closeSession("session-b");
    expect(delayedClose).toMatchObject({ ok: true, value: { status: "revoked" } });
    expect((await revokedStub.getState())?.sessions["session-b"].status).toBe("revoked");
    expect(await revokedStub.getPendingOutbox()).toHaveLength(pendingAfterRevoke.length);
  });

  it("retains unsettled reservations after subscription revocation", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-a", 100, 1_900_000_000_000);
    await stub.openSession({ sessionId: "session-a", assignmentId: "assignment-a", workerId: "worker-a", sourceInstanceId: "instance-a", measurementEpoch: "epoch-a", nowMs: Date.now() });
    await stub.issueGrant({
      sessionId: "session-a", grantId: "grant-a", sequence: 1,
      requestedBytes: 30, nowMs: Date.now(),
      ...GRANT_LEASE
    });
    const revoked = await stub.revoke();
    expect(revoked.status).toBe("revoked");
    expect(revoked.reservedBytes).toBe(30);
    expect((await stub.getState())?.grants["grant-a"].status).toBe("uncertain");
  });
  it("persists an exact partial grant, idempotent retry, and unused-reservation release", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-partial", 100, 1_900_000_000_000);
    await stub.openSession({
      sessionId: "partial-session", assignmentId: "partial-assignment",
      workerId: "partial-worker", sourceInstanceId: "partial-instance",
      measurementEpoch: "partial-epoch", nowMs: Date.now()
    });
    await stub.issueGrant({
      sessionId: "partial-session", grantId: "partial-full-grant", sequence: 1,
      requestedBytes: 80, nowMs: Date.now(), ...GRANT_LEASE
    });
    expect(await stub.settleGrant({
      grantId: "partial-full-grant", reportId: "partial-full-report",
      bytesUp: 40, bytesDown: 37, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    })).toMatchObject({ ok: true });
    expect(await stub.getState()).toMatchObject({ consumedBytes: 77, reservedBytes: 0 });

    const request = {
      sessionId: "partial-session", grantId: "partial-grant", sequence: 2,
      requestedBytes: 40, nowMs: Date.now(), ...GRANT_LEASE
    };
    const first = await stub.issueGrant(request);
    expect(first).toMatchObject({
      ok: true,
      value: { requestedBytes: 40, grantedBytes: 23, status: "open" },
      state: { consumedBytes: 77, reservedBytes: 23 }
    });
    const outboxAfterFirst = await stub.getPendingOutbox();
    expect(await stub.issueGrant(request)).toEqual(first);
    expect(await stub.getPendingOutbox()).toHaveLength(outboxAfterFirst.length);
    expect(await stub.getState()).toMatchObject({ consumedBytes: 77, reservedBytes: 23 });

    const conflict = await stub.issueGrant({ ...request, requestedBytes: 41 });
    expect(conflict).toMatchObject({ ok: false, code: "grant_id_conflict" });
    expect(await stub.getState()).toMatchObject({ consumedBytes: 77, reservedBytes: 23 });

    const settled = await stub.settleGrant({
      grantId: "partial-grant", reportId: "partial-report",
      bytesUp: 3, bytesDown: 5, observedAtMs: GRANT_LEASE.issuedAtMs + 2_000
    });
    expect(settled).toMatchObject({ ok: true, value: { grantedBytes: 23, reportedBytes: 8 } });
    expect(await stub.getState()).toMatchObject({ consumedBytes: 85, reservedBytes: 0 });
  });

  it("does not mutate the Durable Object when quota is exhausted", async () => {
    const stub = newStub();
    await stub.createLedger("subscription-exhausted", 100, 1_900_000_000_000);
    await stub.openSession({
      sessionId: "exhausted-session", assignmentId: "exhausted-assignment",
      workerId: "exhausted-worker", sourceInstanceId: "exhausted-instance",
      measurementEpoch: "exhausted-epoch", nowMs: Date.now()
    });
    await stub.issueGrant({
      sessionId: "exhausted-session", grantId: "exhausted-first", sequence: 1,
      requestedBytes: 100, nowMs: Date.now(), ...GRANT_LEASE
    });
    // The allocator permits only one unresolved Grant per Session. Settle the
    // full reservation first so the next request reaches the zero-quota guard.
    expect(await stub.settleGrant({
      grantId: "exhausted-first", reportId: "exhausted-report",
      bytesUp: 40, bytesDown: 60, observedAtMs: GRANT_LEASE.issuedAtMs + 1_000
    })).toMatchObject({ ok: true });
    const before = await stub.getState();
    const outboxBefore = await stub.getPendingOutbox();
    const rejected = await stub.issueGrant({
      sessionId: "exhausted-session", grantId: "exhausted-second", sequence: 2,
      requestedBytes: 1, nowMs: Date.now(), ...GRANT_LEASE
    });
    expect(rejected).toMatchObject({ ok: false, code: "quota_exhausted" });
    expect(await stub.getState()).toEqual(before);
    expect(await stub.getPendingOutbox()).toEqual(outboxBefore);
  });

});
