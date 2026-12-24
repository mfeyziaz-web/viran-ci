import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { requestWorkerFailover } from "../src/services/worker-failover";

async function seedFailoverScenario() {
  const db = env.DB;
  // Keep each scenario isolated from Workers created by earlier tests.
  await db.prepare("UPDATE workers SET status = 'disabled' WHERE status != 'disabled'").run();
  const suffix = randomUUID();
  const now = Date.now();
  const ids = {
    accountOld: `acct-old-${suffix}`,
    accountNew: `acct-new-${suffix}`,
    workerOld: `worker-old-${suffix}`,
    workerNew: `worker-new-${suffix}`,
    subscription: `sub-${suffix}`,
    assignmentOld: `assignment-old-${suffix}`,
    reservationOld: `reservation-old-${suffix}`,
    poolOldMeasured: `pool-old-measured-${suffix}`,
    poolOldCommitment: `pool-old-commitment-${suffix}`,
    poolNewMeasured: `pool-new-measured-${suffix}`,
    poolNewCommitment: `pool-new-commitment-${suffix}`,
    itemOldMeasured: `item-old-measured-${suffix}`,
    itemOldCommitment: `item-old-commitment-${suffix}`
  };

  const statements = [
    db.prepare(`
      INSERT INTO cloudflare_accounts (
        id, label, cloudflare_account_id, status,
        api_token_ciphertext, token_key_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
    `).bind(ids.accountOld, `old-${suffix}`, `cf-old-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO cloudflare_accounts (
        id, label, cloudflare_account_id, status,
        api_token_ciphertext, token_key_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
    `).bind(ids.accountNew, `new-${suffix}`, `cf-new-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO workers (
        id, account_id, worker_name, status, protocol_capabilities_json,
        last_heartbeat_at, last_service_check_at, last_service_success_at,
        consecutive_heartbeat_failures, consecutive_service_failures,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'active', '{}', ?, ?, ?, 0, 0, ?, ?)
    `).bind(ids.workerOld, ids.accountOld, `old-worker-${suffix}`, now, now, now, now, now),
    db.prepare(`
      INSERT INTO workers (
        id, account_id, worker_name, status, protocol_capabilities_json,
        last_heartbeat_at, last_service_check_at, last_service_success_at,
        consecutive_heartbeat_failures, consecutive_service_failures,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'active', '{}', ?, ?, ?, 0, 0, ?, ?)
    `).bind(ids.workerNew, ids.accountNew, `new-worker-${suffix}`, now, now, now, now, now),
    db.prepare(`
      INSERT INTO subscriptions (
        id, status, quota_bytes, used_bytes, reserved_bytes,
        starts_at, expires_at, created_at, updated_at
      ) VALUES (?, 'active', 1000000, 0, 0, ?, ?, ?, ?)
    `).bind(ids.subscription, now, now + 86400000, now, now),
    db.prepare(`
      INSERT INTO worker_assignments (
        id, subscription_id, worker_id, account_id, generation, status,
        operation_type, idempotency_key, created_at, provisioning_started_at, activated_at
      ) VALUES (?, ?, ?, ?, 1, 'active', 'normal', ?, ?, ?, ?)
    `).bind(ids.assignmentOld, ids.subscription, ids.workerOld, ids.accountOld, `old-${suffix}`, now, now, now),
    db.prepare(`
      INSERT INTO capacity_pools (
        id, worker_id, resource_type, unit, accounting_mode, measurement_kind,
        operational_limit, created_at, updated_at
      ) VALUES (?, ?, 'throughput', 'mbps', 'measured', 'gauge', 100, ?, ?)
    `).bind(ids.poolOldMeasured, ids.workerOld, now, now),
    db.prepare(`
      INSERT INTO capacity_pools (
        id, account_id, resource_type, unit, accounting_mode, measurement_kind,
        operational_limit, created_at, updated_at
      ) VALUES (?, ?, 'worker_slots', 'slots', 'commitment', 'gauge', 20, ?, ?)
    `).bind(ids.poolOldCommitment, ids.accountOld, now, now),
    db.prepare(`
      INSERT INTO capacity_pools (
        id, worker_id, resource_type, unit, accounting_mode, measurement_kind,
        operational_limit, created_at, updated_at
      ) VALUES (?, ?, 'throughput', 'mbps', 'measured', 'gauge', 100, ?, ?)
    `).bind(ids.poolNewMeasured, ids.workerNew, now, now),
    db.prepare(`
      INSERT INTO capacity_pools (
        id, account_id, resource_type, unit, accounting_mode, measurement_kind,
        operational_limit, created_at, updated_at
      ) VALUES (?, ?, 'worker_slots', 'slots', 'commitment', 'gauge', 20, ?, ?)
    `).bind(ids.poolNewCommitment, ids.accountNew, now, now),
    db.prepare(`
      INSERT INTO capacity_reservations (
        id, operation_type, subscription_id, assignment_id, idempotency_key,
        status, created_at, updated_at
      ) VALUES (?, 'normal', ?, ?, ?, 'pending', ?, ?)
    `).bind(ids.reservationOld, ids.subscription, ids.assignmentOld, `old-res-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO capacity_reservation_items (
        id, reservation_id, capacity_pool_id, requested_amount, created_at
      ) VALUES (?, ?, ?, 10, ?)
    `).bind(ids.itemOldMeasured, ids.reservationOld, ids.poolOldMeasured, now),
    db.prepare(`
      INSERT INTO capacity_reservation_items (
        id, reservation_id, capacity_pool_id, requested_amount, created_at
      ) VALUES (?, ?, ?, 2, ?)
    `).bind(ids.itemOldCommitment, ids.reservationOld, ids.poolOldCommitment, now)
  ];

  await db.batch(statements);

  const events = [
    db.prepare(`
      INSERT INTO capacity_accounting_events (
        id, capacity_pool_id, reservation_id, reservation_item_id, assignment_id,
        event_type, accounting_mode, unit, delta_reserved_amount,
        delta_consumed_amount, delta_committed_amount, delta_released_amount,
        delta_overage_amount, idempotency_key, occurred_at, recorded_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, 'reserve', 'measured', 'mbps', 10, 0, 0, 0, 0, ?, ?, ?, '{}')
    `).bind(`old-reserve-m-${suffix}`, ids.poolOldMeasured, ids.reservationOld, ids.itemOldMeasured, ids.assignmentOld, `old-event-m-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO capacity_accounting_events (
        id, capacity_pool_id, reservation_id, reservation_item_id, assignment_id,
        event_type, accounting_mode, unit, delta_reserved_amount,
        delta_consumed_amount, delta_committed_amount, delta_released_amount,
        delta_overage_amount, idempotency_key, occurred_at, recorded_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, 'reserve', 'commitment', 'slots', 2, 0, 0, 0, 0, ?, ?, ?, '{}')
    `).bind(`old-reserve-c-${suffix}`, ids.poolOldCommitment, ids.reservationOld, ids.itemOldCommitment, ids.assignmentOld, `old-event-res-c-${suffix}`, now, now),
    db.prepare(`
      INSERT INTO capacity_accounting_events (
        id, capacity_pool_id, reservation_id, reservation_item_id, assignment_id,
        event_type, accounting_mode, unit, delta_reserved_amount,
        delta_consumed_amount, delta_committed_amount, delta_released_amount,
        delta_overage_amount, idempotency_key, occurred_at, recorded_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, 'commit', 'commitment', 'slots', -2, 0, 2, 0, 0, ?, ?, ?, '{}')
    `).bind(`old-commit-c-${suffix}`, ids.poolOldCommitment, ids.reservationOld, ids.itemOldCommitment, ids.assignmentOld, `old-event-commit-c-${suffix}`, now, now),
    db.prepare(`
      UPDATE capacity_reservations SET status = 'committed', updated_at = ? WHERE id = ?
    `).bind(now, ids.reservationOld)
  ];
  await db.batch(events);

  return { ids, now };
}

describe("Worker failover runtime service", () => {
  it("fails closed when destination health evidence is stale", async () => {
    const { ids, now } = await seedFailoverScenario();
    await env.DB.prepare(
      "UPDATE workers SET last_service_check_at = ? WHERE id = ?"
    ).bind(now - 120_000, ids.workerNew).run();

    const input = {
      subscriptionId: ids.subscription,
      failedAssignmentId: ids.assignmentOld,
      idempotencyKey: randomUUID(),
      reasonCode: "worker_unhealthy",
      requestedAt: now,
      freshness: {
        maxHeartbeatAgeMs: 60_000,
        maxServiceCheckAgeMs: 60_000,
        maxServiceSuccessAgeMs: 60_000
      }
    };

    const result = await requestWorkerFailover({ DB: env.DB }, input);
    expect(result.status).toBe("no_candidate");

    const assignments = await env.DB.prepare(
      "SELECT id, status FROM worker_assignments WHERE subscription_id = ?"
    ).bind(ids.subscription).all<{ id: string; status: string }>();

    expect(assignments.results).toHaveLength(1);
    expect(assignments.results?.[0]).toMatchObject({
      id: ids.assignmentOld,
      status: "active"
    });

    const notification = await env.DB.prepare(
      "SELECT event_type AS eventType, assignment_id AS assignmentId, payload_json AS payloadJson FROM worker_failover_outbox WHERE decision_id = (SELECT id FROM worker_selection_decisions WHERE subscription_id = ? ORDER BY created_at DESC LIMIT 1)"
    ).bind(ids.subscription).first<{ eventType: string; assignmentId: string | null; payloadJson: string }>();
    expect(notification?.eventType).toBe("worker.failover.no_candidate");
    expect(notification?.assignmentId).toBeNull();
    expect(JSON.parse(notification!.payloadJson)).toMatchObject({
      subscription_id: ids.subscription,
      source_assignment_id: ids.assignmentOld,
      reason_code: "worker_unhealthy"
    });
  });

  it("fails closed when destination operational capacity is unknown", async () => {
    const { ids, now } = await seedFailoverScenario();
    await env.DB.prepare(
      "UPDATE capacity_pools SET operational_limit = NULL WHERE id = ?"
    ).bind(ids.poolNewMeasured).run();

    const poolAfterUpdate = await env.DB.prepare(
      "SELECT operational_limit AS operationalLimit FROM capacity_pools WHERE id = ?"
    ).bind(ids.poolNewMeasured).first<{ operationalLimit: number | null }>();
    expect(poolAfterUpdate?.operationalLimit).toBeNull();

    const input = {
      subscriptionId: ids.subscription,
      failedAssignmentId: ids.assignmentOld,
      idempotencyKey: randomUUID(),
      reasonCode: "worker_unhealthy",
      requestedAt: now,
      freshness: {
        maxHeartbeatAgeMs: 60_000,
        maxServiceCheckAgeMs: 60_000,
        maxServiceSuccessAgeMs: 60_000
      }
    };

    const result = await requestWorkerFailover({ DB: env.DB }, input);
    const candidateRecord = result.status === "activated"
      ? await env.DB.prepare(
          "SELECT ranking_details_json FROM worker_selection_candidates WHERE decision_id = ? AND worker_id = ?"
        ).bind(result.decisionId, ids.workerNew).first<{ ranking_details_json: string | null }>()
      : null;
    expect(result.status, candidateRecord?.ranking_details_json ?? "no candidate record").toBe("no_candidate");

    const assignments = await env.DB.prepare(
      "SELECT id FROM worker_assignments WHERE subscription_id = ?"
    ).bind(ids.subscription).all<{ id: string }>();

    expect(assignments.results).toHaveLength(1);
  });

  it("atomically replaces an active assignment across measured and commitment pools", async () => {
    const { ids, now } = await seedFailoverScenario();
    const input = {
      subscriptionId: ids.subscription,
      failedAssignmentId: ids.assignmentOld,
      idempotencyKey: randomUUID(),
      reasonCode: "worker_unhealthy",
      requestedAt: now,
      freshness: {
        maxHeartbeatAgeMs: 60_000,
        maxServiceCheckAgeMs: 60_000,
        maxServiceSuccessAgeMs: 60_000
      }
    };

    const result = await requestWorkerFailover({ DB: env.DB }, input);
    expect(result.status).toBe("activated");
    if (result.status !== "activated") return;

    expect(result.workerId).toBe(ids.workerNew);

    const assignments = await env.DB.prepare(`
      SELECT id, status FROM worker_assignments
       WHERE subscription_id = ? ORDER BY generation
    `).bind(ids.subscription).all<{ id: string; status: string }>();

    expect(assignments.results).toHaveLength(2);
    expect(assignments.results?.[0]).toMatchObject({ id: ids.assignmentOld, status: "failed" });
    expect(assignments.results?.[1]).toMatchObject({ id: result.assignmentId, status: "active" });

    const pools = await env.DB.prepare(`
      SELECT id, reserved_amount, committed_amount
        FROM capacity_pools
       WHERE id IN (?, ?, ?, ?)
    `).bind(
      ids.poolOldMeasured, ids.poolOldCommitment,
      ids.poolNewMeasured, ids.poolNewCommitment
    ).all<{ id: string; reserved_amount: number; committed_amount: number }>();

    const byId = new Map((pools.results ?? []).map((pool) => [pool.id, pool]));
    expect(byId.get(ids.poolOldMeasured)?.reserved_amount).toBe(0);
    expect(byId.get(ids.poolOldCommitment)?.committed_amount).toBe(0);
    expect(byId.get(ids.poolNewMeasured)?.reserved_amount).toBe(10);
    expect(byId.get(ids.poolNewCommitment)?.committed_amount).toBe(2);

    const notification = await env.DB.prepare(
      "SELECT event_type AS eventType, assignment_id AS assignmentId, payload_json AS payloadJson FROM worker_failover_outbox WHERE decision_id = ?"
    ).bind(result.decisionId).first<{ eventType: string; assignmentId: string | null; payloadJson: string }>();
    expect(notification?.eventType).toBe("worker.failover.completed");
    expect(notification?.assignmentId).toBe(result.assignmentId);
    expect(JSON.parse(notification!.payloadJson)).toMatchObject({
      subscription_id: ids.subscription,
      source_assignment_id: ids.assignmentOld,
      target_assignment_id: result.assignmentId,
      target_worker_id: ids.workerNew,
      reason_code: "worker_unhealthy"
    });

    const replay = await requestWorkerFailover({ DB: env.DB }, input);
    expect(replay.status).toBe("already_processed");

    await env.DB.prepare(
      "UPDATE workers SET status = 'unhealthy', updated_at = ? WHERE id = ?"
    ).bind(now + 1, ids.workerNew).run();

    const replayAfterLaterFailure = await requestWorkerFailover({ DB: env.DB }, input);
    expect(replayAfterLaterFailure.status).toBe("already_processed");
  });
});
