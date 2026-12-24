import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createWorkerInfrastructureOperation,
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_000_000;
const VERSION_ID = "497f6eca-6276-4993-bfeb-53cbbbba6f08";
const DEPLOYMENT_ID = "597f6eca-6276-4993-bfeb-53cbbbba6f09";

async function seedWorker(prefix: string): Promise<{ workerId: string; accountId: string }> {
  const db = env.PRODUCTION_MIGRATION_DB;
  const accountId = prefix + "-account";
  const workerId = prefix + "-worker";
  await db.batch([
    db.prepare(`
      INSERT INTO cloudflare_accounts (
        id, label, cloudflare_account_id, status, api_token_ciphertext,
        token_key_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
    `).bind(accountId, prefix + "-label", prefix + "-cf-account", NOW, NOW),
    db.prepare(`
      INSERT INTO workers (
        id, account_id, worker_name, service_url, status,
        protocol_capabilities_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
    `).bind(workerId, accountId, prefix + "-name", NOW, NOW)
  ]);
  return { workerId, accountId };
}

function createInput(worker: { workerId: string; accountId: string }, suffix: string) {
  return {
    id: "infra-op-" + suffix,
    workerId: worker.workerId,
    accountId: worker.accountId,
    operationType: "deployment_create" as const,
    idempotencyKey: "deploy-key-" + suffix,
    requestFingerprint: "a".repeat(64),
    operationMarker: "VIRAN deployment operation:" + suffix,
    targetVersionId: VERSION_ID,
    now: NOW
  };
}

describe("Worker infrastructure operation repository", () => {
  it("creates an operation and its immutable creation event atomically", async () => {
    const worker = await seedWorker("infra-create-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());

    const result = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);
    expect(result).toMatchObject({
      status: "created",
      operation: {
        id: input.id,
        workerId: worker.workerId,
        accountId: worker.accountId,
        operationType: "deployment_create",
        state: "queued",
        attemptCount: 0
      }
    });

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
    `).bind(input.id).all();
    expect(events.results).toEqual([{
      sequenceNumber: 1,
      eventType: "created",
      fromState: null,
      toState: "queued"
    }]);
  });

  it("returns the same operation for an identical idempotent request", async () => {
    const worker = await seedWorker("infra-idem-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    const first = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);
    const second = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      ...input,
      id: "infra-op-other-" + crypto.randomUUID()
    });

    expect(first.status).toBe("created");
    expect(second).toMatchObject({
      status: "existing",
      operation: { id: input.id, requestFingerprint: input.requestFingerprint }
    });
  });

  it("collapses concurrent identical idempotent creates into one operation", async () => {
    const worker = await seedWorker("infra-idem-race-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    const competingInput = {
      ...input,
      id: "infra-op-competing-" + crypto.randomUUID()
    };

    // Hold both create batches until both requests have completed their
    // initial idempotency lookup, forcing the unique-key race.
    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const results = await Promise.all([
      createWorkerInfrastructureOperation(racingDb, input),
      createWorkerInfrastructureOperation(racingDb, competingInput)
    ]);

    expect(results.filter(result => result.status === "created")).toHaveLength(1);
    expect(results.filter(result => result.status === "existing")).toHaveLength(1);
    const operationIds = results.map(result =>
      result.status === "error" ? null : result.operation.id
    );
    expect(new Set(operationIds)).toEqual(new Set([input.id]));

    const operations = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT id FROM worker_infrastructure_operations
       WHERE worker_id = ? AND idempotency_key = ?
    `).bind(worker.workerId, input.idempotencyKey).all<{ id: string }>();
    expect(operations.results).toEqual([{ id: input.id }]);

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
    `).bind(input.id).all();
    expect(events.results).toEqual([{ sequenceNumber: 1, eventType: "created" }]);
  });

  it("rejects a concurrent idempotency-key race with a different fingerprint", async () => {
    const worker = await seedWorker("infra-idem-conflict-race-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    const conflictingInput = {
      ...input,
      id: "infra-op-conflicting-" + crypto.randomUUID(),
      requestFingerprint: "b".repeat(64)
    };

    // Force both requests to pass the initial lookup before either insert.
    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const results = await Promise.all([
      createWorkerInfrastructureOperation(racingDb, input),
      createWorkerInfrastructureOperation(racingDb, conflictingInput)
    ]);

    expect(results.filter(result => result.status === "created")).toHaveLength(1);
    expect(results.filter(result =>
      result.status === "error" && result.code === "idempotency_conflict"
    )).toHaveLength(1);

    const winner = results.find(result => result.status === "created");
    if (!winner || winner.status !== "created") throw new Error("missing_winning_operation");
    const persisted = await getWorkerInfrastructureOperation(
      env.PRODUCTION_MIGRATION_DB, winner.operation.id
    );
    expect(persisted).toMatchObject({
      id: winner.operation.id,
      workerId: worker.workerId,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: winner.operation.requestFingerprint
    });

    const operations = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT id FROM worker_infrastructure_operations
       WHERE worker_id = ? AND idempotency_key = ?
    `).bind(worker.workerId, input.idempotencyKey).all<{ id: string }>();
    expect(operations.results).toEqual([{ id: winner.operation.id }]);
  });

  it("rejects reuse of an idempotency key with a different fingerprint", async () => {
    const worker = await seedWorker("infra-conflict-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    const result = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      ...input,
      id: "infra-op-conflict-" + crypto.randomUUID(),
      requestFingerprint: "b".repeat(64)
    });
    expect(result).toEqual({ status: "error", code: "idempotency_conflict" });
  });

  it("allows only one concurrent unresolved operation per Worker", async () => {
    const worker = await seedWorker("infra-worker-lock-race-" + crypto.randomUUID());
    const first = createInput(worker, crypto.randomUUID());
    const competing = {
      ...createInput(worker, crypto.randomUUID()),
      id: "infra-op-competing-" + crypto.randomUUID()
    };

    // Force both requests to pass idempotency lookup before either insert.
    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const results = await Promise.all([
      createWorkerInfrastructureOperation(racingDb, first),
      createWorkerInfrastructureOperation(racingDb, competing)
    ]);

    expect(results.filter(result => result.status === "created")).toHaveLength(1);
    expect(results.filter(result =>
      result.status === "error" && result.code === "operation_state_conflict"
    )).toHaveLength(1);

    const winner = results.find(result => result.status === "created");
    if (!winner || winner.status !== "created") throw new Error("missing_winning_operation");
    const operations = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT id, idempotency_key AS idempotencyKey
        FROM worker_infrastructure_operations
       WHERE worker_id = ? AND completed_at IS NULL
         AND state NOT IN ('succeeded', 'failed', 'cancelled')
    `).bind(worker.workerId).all<{ id: string; idempotencyKey: string }>();
    expect(operations.results).toEqual([{
      id: winner.operation.id,
      idempotencyKey: winner.operation.idempotencyKey
    }]);

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
    `).bind(winner.operation.id).all();
    expect(events.results).toEqual([{ sequenceNumber: 1, eventType: "created" }]);
  });

  it("enforces one unresolved operation per Worker", async () => {
    const worker = await seedWorker("infra-lock-" + crypto.randomUUID());
    const first = createInput(worker, crypto.randomUUID());
    const second = createInput(worker, crypto.randomUUID());

    expect((await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, first)).status)
      .toBe("created");
    expect(await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, second))
      .toEqual({ status: "error", code: "operation_state_conflict" });
  });

  it("allows only one concurrent compare-and-set transition from the same state", async () => {
    const worker = await seedWorker("infra-transition-race-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    // Both callers read the same queued state before either transition batch.
    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const results = await Promise.all([
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 1
      }),
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 2
      })
    ]);

    expect(results.filter(result => result.status === "updated")).toHaveLength(1);
    expect(results.filter(result =>
      result.status === "error" && result.code === "operation_state_conflict"
    )).toHaveLength(1);

    const persisted = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(persisted).toMatchObject({
      id: input.id,
      state: "running",
      attemptCount: 1,
      startedAt: expect.any(Number)
    });

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
       ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toEqual([
      { sequenceNumber: 1, eventType: "created", fromState: null, toState: "queued" },
      { sequenceNumber: 2, eventType: "state_changed", fromState: "queued", toState: "running" }
    ]);
  });

  it("allows only one concurrent queued cancellation or execution start", async () => {
    const worker = await seedWorker("infra-cancel-start-race-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    // Cancellation and the execution dispatcher both read queued before either
    // compare-and-set batch is released.
    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const cancelledAt = NOW + 1;
    const startedAt = NOW + 2;
    const results = await Promise.all([
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "queued", nextState: "cancelled",
        now: cancelledAt
      }),
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "queued", nextState: "running",
        now: startedAt
      })
    ]);

    expect(results.filter(result => result.status === "updated")).toHaveLength(1);
    expect(results.filter(result =>
      result.status === "error" && result.code === "operation_state_conflict"
    )).toHaveLength(1);

    const persisted = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(["cancelled", "running"]).toContain(persisted?.state);
    if (persisted?.state === "cancelled") {
      expect(persisted).toMatchObject({
        completedAt: cancelledAt,
        startedAt: null,
        attemptCount: 0
      });
    } else {
      expect(persisted).toMatchObject({
        completedAt: null,
        startedAt,
        attemptCount: 1
      });
    }

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toHaveLength(2);
    expect(events.results[0]).toMatchObject({
      sequenceNumber: 1, eventType: "created", fromState: null, toState: "queued"
    });
    expect(events.results[1]).toMatchObject({
      sequenceNumber: 2, fromState: "queued", toState: persisted?.state
    });
  });

  it("allows only one concurrent terminal outcome from a running operation", async () => {
    const worker = await seedWorker("infra-terminal-race-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);
    const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 1
    });
    expect(started.status).toBe("updated");

    // Competing success and failure handlers both observe the same running state.
    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const successAt = NOW + 2;
    const failureAt = NOW + 3;
    const results = await Promise.all([
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "running", nextState: "succeeded",
        now: successAt, remoteWorkerId: "terminal-race-cloudflare-worker"
      }),
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "running", nextState: "failed",
        now: failureAt, safeErrorCode: "deployment_create_failed"
      })
    ]);

    expect(results.filter(result => result.status === "updated")).toHaveLength(1);
    expect(results.filter(result =>
      result.status === "error" && result.code === "operation_state_conflict"
    )).toHaveLength(1);

    const persisted = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(["succeeded", "failed"]).toContain(persisted?.state);
    expect([successAt, failureAt]).toContain(persisted?.completedAt);
    expect(persisted?.completedAt).not.toBeNull();

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState,
             safe_error_code AS safeErrorCode
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toHaveLength(3);
    expect(events.results[2]).toMatchObject({
      sequenceNumber: 3,
      fromState: "running",
      toState: persisted?.state
    });
    if (persisted?.state === "failed") {
      expect(events.results[2]).toMatchObject({
        eventType: "error_recorded",
        safeErrorCode: "deployment_create_failed"
      });
    } else {
      expect(events.results[2]).toMatchObject({
        eventType: "remote_observed",
        safeErrorCode: null
      });
    }
  });

  it("records transitions and resolves an ambiguous operation only through reconciliation", async () => {
    const worker = await seedWorker("infra-reconcile-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    const start = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 1
    });
    expect(start).toMatchObject({ status: "updated", operation: { state: "running", attemptCount: 1 } });

    const unknown = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "running", nextState: "outcome_unknown", now: NOW + 2,
      safeErrorCode: "deployment_outcome_unknown"
    });
    expect(unknown).toMatchObject({
      status: "updated",
      operation: { state: "outcome_unknown", completedAt: null, lastErrorCode: "deployment_outcome_unknown" }
    });

    const directSuccess = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "outcome_unknown", nextState: "succeeded", now: NOW + 3
    });
    expect(directSuccess).toEqual({ status: "error", code: "operation_state_conflict" });

    const reconciling = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "outcome_unknown", nextState: "reconciling", now: NOW + 4
    });
    expect(reconciling).toMatchObject({ status: "updated", operation: { state: "reconciling" } });

    const completed = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "reconciling", nextState: "succeeded", now: NOW + 5,
      remoteWorkerId: "immutable-cloudflare-worker-id",
      remoteVersionId: VERSION_ID,
      remoteDeploymentId: DEPLOYMENT_ID
    });
    expect(completed).toMatchObject({
      status: "updated",
      operation: {
        state: "succeeded",
        completedAt: NOW + 5,
        remoteWorkerId: "immutable-cloudflare-worker-id",
        remoteVersionId: VERSION_ID,
        remoteDeploymentId: DEPLOYMENT_ID
      }
    });

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toEqual([
      { sequenceNumber: 1, eventType: "created", fromState: null, toState: "queued" },
      { sequenceNumber: 2, eventType: "state_changed", fromState: "queued", toState: "running" },
      { sequenceNumber: 3, eventType: "error_recorded", fromState: "running", toState: "outcome_unknown" },
      { sequenceNumber: 4, eventType: "state_changed", fromState: "outcome_unknown", toState: "reconciling" },
      { sequenceNumber: 5, eventType: "reconciled", fromState: "reconciling", toState: "succeeded" }
    ]);
  });

  it("does not allow a remote identity to be rebound", async () => {
    const worker = await seedWorker("infra-remote-id-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 1,
      remoteWorkerId: "remote-worker-a"
    });
    const result = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "running", nextState: "outcome_unknown", now: NOW + 2,
      remoteWorkerId: "remote-worker-b"
    });
    expect(result).toEqual({ status: "error", code: "remote_identity_conflict" });
  });

  it("returns null for an unknown operation", async () => {
    expect(await getWorkerInfrastructureOperation(
      env.PRODUCTION_MIGRATION_DB, "missing-infrastructure-operation"
    )).toBeNull();
  });
});


describe("Worker infrastructure audit integrity triggers", () => {
  it("prevents rebinding an observed Cloudflare remote identity", async () => {
    const worker = await seedWorker("infra-immutable-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id,
      expectedState: "queued",
      nextState: "running",
      now: NOW + 1,
      remoteWorkerId: "remote-worker-original"
    });
    expect(started.status).toBe("updated");

    await expect(env.PRODUCTION_MIGRATION_DB.prepare(`
      UPDATE worker_infrastructure_operations
         SET remote_worker_id = ?
       WHERE id = ?
    `).bind("remote-worker-rebound", input.id).run()).rejects.toThrow();

    const row = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(row?.remoteWorkerId).toBe("remote-worker-original");
  });

  it("keeps a concurrent losing transition from appending a duplicate audit event", async () => {
    const worker = await seedWorker("infra-transition-race-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const results = await Promise.all([
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 1
      }),
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 2
      })
    ]);

    expect(results.filter(result => result.status === "updated")).toHaveLength(1);
    expect(results.filter(result => result.status === "error")).toEqual([
      { status: "error", code: "operation_state_conflict" }
    ]);

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toEqual([
      { sequenceNumber: 1, fromState: null, toState: "queued" },
      { sequenceNumber: 2, fromState: "queued", toState: "running" }
    ]);

    const operation = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(operation).toMatchObject({ state: "running", attemptCount: 1 });
  });

  it("rejects an audit event whose from_state breaks the prior event chain", async () => {
    const worker = await seedWorker("infra-chain-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    await expect(env.PRODUCTION_MIGRATION_DB.prepare(`
      INSERT INTO worker_infrastructure_operation_events (
        id, operation_id, sequence_number, event_type, from_state, to_state, created_at
      ) VALUES (?, ?, 2, 'state_changed', 'running', 'queued', ?)
    `).bind(crypto.randomUUID(), input.id, NOW + 1).run()).rejects.toThrow();

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all<{ sequence_number: number }>();
    expect(events.results).toEqual([{ sequence_number: 1 }]);
  });

  it("allows only one concurrent stale-lease takeover for the same reconciliation checkpoint", async () => {
    const worker = await seedWorker("infra-lease-takeover-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);
    const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "queued", nextState: "running", now: NOW + 1
    });
    expect(started.status).toBe("updated");
    const unknown = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "running", nextState: "outcome_unknown", now: NOW + 2
    });
    expect(unknown.status).toBe("updated");
    const checkpointAt = NOW + 3;
    const reconciling = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id, expectedState: "outcome_unknown", nextState: "reconciling",
      now: checkpointAt
    });
    expect(reconciling.status).toBe("updated");

    let waitingBatches = 0;
    let releaseBatches!: () => void;
    const batchGate = new Promise<void>(resolve => { releaseBatches = resolve; });
    const racingDb = new Proxy(env.PRODUCTION_MIGRATION_DB, {
      get(target, property) {
        if (property === "batch") {
          return async (...args: Parameters<D1Database["batch"]>) => {
            waitingBatches += 1;
            if (waitingBatches === 2) releaseBatches();
            await batchGate;
            return target.batch(...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as D1Database;

    const results = await Promise.all([
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "reconciling",
        expectedLastCheckedAt: checkpointAt,
        nextState: "outcome_unknown", now: NOW + 6 * 60 * 1000,
        nextReconcileAt: NOW + 6 * 60 * 1000,
        safeErrorCode: "reconciliation_lease_expired"
      }),
      transitionWorkerInfrastructureOperation(racingDb, {
        operationId: input.id, expectedState: "reconciling",
        expectedLastCheckedAt: checkpointAt,
        nextState: "outcome_unknown", now: NOW + 7 * 60 * 1000,
        nextReconcileAt: NOW + 7 * 60 * 1000,
        safeErrorCode: "reconciliation_lease_expired"
      })
    ]);

    expect(results.filter(result => result.status === "updated")).toHaveLength(1);
    expect(results.filter(result => result.status === "error")).toEqual([
      { status: "error", code: "operation_state_conflict" }
    ]);

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, from_state AS fromState,
             to_state AS toState, safe_error_code AS safeErrorCode
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toHaveLength(5);
    expect(events.results.map(event => event.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(events.results[4]).toMatchObject({
      sequenceNumber: 5, fromState: "reconciling",
      toState: "outcome_unknown", safeErrorCode: "reconciliation_lease_expired"
    });

    const operation = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(operation).toMatchObject({
      state: "outcome_unknown",
      lastErrorCode: "reconciliation_lease_expired"
    });
    expect([NOW + 6 * 60 * 1000, NOW + 7 * 60 * 1000]).toContain(operation?.lastCheckedAt);
  });

});


describe("Worker infrastructure cancellation safety", () => {
  it("rejects cancellation after execution has started and preserves the audit chain", async () => {
    const worker = await seedWorker("infra-running-cancel-guard-" + crypto.randomUUID());
    const input = createInput(worker, crypto.randomUUID());
    await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input);

    const startedAt = NOW + 1;
    const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id,
      expectedState: "queued",
      nextState: "running",
      now: startedAt
    });
    expect(started).toMatchObject({
      status: "updated",
      operation: { state: "running", startedAt, completedAt: null, attemptCount: 1 }
    });

    // Once a remote mutation may be in flight, cancellation cannot safely
    // release the Worker lock; the operation must finish or be reconciled.
    const cancellation = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
      operationId: input.id,
      expectedState: "running",
      nextState: "cancelled",
      now: NOW + 2
    });
    expect(cancellation).toEqual({
      status: "error",
      code: "operation_state_conflict"
    });

    const persisted = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, input.id);
    expect(persisted).toMatchObject({
      id: input.id,
      state: "running",
      startedAt,
      completedAt: null,
      attemptCount: 1
    });

    const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ? ORDER BY sequence_number
    `).bind(input.id).all();
    expect(events.results).toEqual([
      { sequenceNumber: 1, eventType: "created", fromState: null, toState: "queued" },
      { sequenceNumber: 2, eventType: "state_changed", fromState: "queued", toState: "running" }
    ]);
  });
});
