import { buildWorkerFailoverOutboxInsert } from "./worker-failover-outbox";

export interface FailoverRuntimeEnv {
  DB: D1Database;
}

export interface FailoverFreshnessPolicy {
  maxHeartbeatAgeMs: number;
  maxServiceCheckAgeMs: number;
  maxServiceSuccessAgeMs: number;
}

export interface WorkerFailoverRequest {
  subscriptionId: string;
  failedAssignmentId: string;
  idempotencyKey: string;
  reasonCode: string;
  requestedAt: number;
  freshness: FailoverFreshnessPolicy;
}

export type WorkerFailoverResult =
  | {
      status: "activated" | "already_processed";
      decisionId: string;
      assignmentId: string;
      reservationId: string;
      workerId: string;
      accountId: string;
    }
  | {
      status: "no_candidate";
      decisionId: string;
      reason: string;
    };

interface SourceResource {
  poolId: string;
  resourceType: string;
  unit: string;
  accountingMode: "measured" | "commitment";
  scope: "worker" | "account";
  requestedAmount: number;
  consumedAmount: number;
}

interface SourceAssignment {
  id: string;
  subscriptionId: string;
  workerId: string;
  accountId: string;
  generation: number;
  nextGeneration: number;
  anotherActive: number;
  status: string;
  subscriptionStatus: string;
  quotaBytes: number;
  usedBytes: number;
  expiresAt: number | null;
}

interface CandidateWorker {
  workerId: string;
  accountId: string;
  accountStatus: string;
  workerStatus: string;
  lastHeartbeatAt: number | null;
  lastServiceCheckAt: number | null;
  lastServiceSuccessAt: number | null;
  heartbeatFailures: number;
  serviceFailures: number;
  activeAssignments: number;
}

interface CandidatePool {
  id: string;
  resourceType: string;
  unit: string;
  accountingMode: "measured" | "commitment";
  operationalLimit: number | null;
  consumedAmount: number;
  committedAmount: number;
  reservedAmount: number;
  isOverCapacity: number;
  scopeRank: number;
}

interface EvaluatedCandidate {
  worker: CandidateWorker;
  pools: Array<{ resource: SourceResource; pool: CandidatePool; amount: number; headroom: number; headroomBps: number }>;
  headroomScoreBps: number;
  rejectionReason: string | null;
}

const ALGORITHM_VERSION = "viran-failover-v1";
const CAPACITY_POLICY_VERSION = "measured-commitment-v1";
const SAFE_INTEGER_MAX = Number.MAX_SAFE_INTEGER;

function assertRequest(input: WorkerFailoverRequest): void {
  if (!input.subscriptionId || !input.failedAssignmentId || !input.idempotencyKey || !input.reasonCode) {
    throw new Error("invalid_failover_request");
  }
  if (!Number.isSafeInteger(input.requestedAt) || input.requestedAt <= 0) {
    throw new Error("invalid_requested_at");
  }
  for (const value of Object.values(input.freshness)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error("invalid_health_freshness_policy");
    }
  }
}

async function stableId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex.slice(0, 40)}`;
}

function isFresh(timestamp: number | null, now: number, maxAge: number): boolean {
  return timestamp !== null && timestamp <= now && now - timestamp <= maxAge;
}

async function readExistingResult(
  db: D1Database,
  decisionId: string
): Promise<WorkerFailoverResult | null> {
  const decision = await db.prepare(
    "SELECT id, selected_worker_id, selected_account_id FROM worker_selection_decisions WHERE id = ?"
  ).bind(decisionId).first<{
    id: string;
    selected_worker_id: string | null;
    selected_account_id: string | null;
  }>();

  if (!decision) return null;
  if (!decision.selected_worker_id || !decision.selected_account_id) {
    return { status: "no_candidate", decisionId, reason: "no_eligible_worker_recorded" };
  }

  const assignment = await db.prepare(
    "SELECT id, status FROM worker_assignments WHERE created_by_decision_id = ?"
  ).bind(decisionId).first<{ id: string; status: string }>();

  const reservation = assignment
    ? await db.prepare(
        "SELECT id FROM capacity_reservations WHERE assignment_id = ?"
      ).bind(assignment.id).first<{ id: string }>()
    : null;

  if (!assignment || !reservation) {
    throw new Error("failover_idempotency_record_incomplete");
  }

  return {
    status: "already_processed",
    decisionId,
    assignmentId: assignment.id,
    reservationId: reservation.id,
    workerId: decision.selected_worker_id,
    accountId: decision.selected_account_id
  };
}

async function readSource(
  db: D1Database,
  input: WorkerFailoverRequest
): Promise<{ assignment: SourceAssignment; resources: SourceResource[] }> {
  const assignment = await db.prepare(`
    SELECT a.id, a.subscription_id AS subscriptionId, a.worker_id AS workerId,
           a.account_id AS accountId, a.generation,
           (SELECT COALESCE(MAX(generation), 0) + 1 FROM worker_assignments WHERE subscription_id = a.subscription_id) AS nextGeneration,
           (SELECT COUNT(*) FROM worker_assignments other WHERE other.subscription_id = a.subscription_id AND other.status = 'active' AND other.id != a.id) AS anotherActive,
           a.status,
           s.status AS subscriptionStatus, s.quota_bytes AS quotaBytes,
           s.used_bytes AS usedBytes, s.expires_at AS expiresAt
      FROM worker_assignments a
      JOIN subscriptions s ON s.id = a.subscription_id
     WHERE a.id = ? AND a.subscription_id = ?
  `).bind(input.failedAssignmentId, input.subscriptionId).first<SourceAssignment>();

  if (!assignment) throw new Error("source_assignment_not_found");
  if (assignment.anotherActive > 0) throw new Error("subscription_already_has_another_active_assignment");
  if (assignment.generation + 1 !== assignment.nextGeneration) throw new Error("source_assignment_not_latest_generation");
  if (!["active", "draining", "failed", "ended", "revoked"].includes(assignment.status)) {
    throw new Error("source_assignment_not_failover_eligible");
  }
  if (assignment.subscriptionStatus !== "active" ||
      assignment.usedBytes >= assignment.quotaBytes ||
      (assignment.expiresAt !== null && assignment.expiresAt <= input.requestedAt)) {
    throw new Error("subscription_not_active_or_quota_exhausted");
  }

  const result = await db.prepare(`
    SELECT p.id AS poolId, p.resource_type AS resourceType, p.unit,
           p.accounting_mode AS accountingMode,
           CASE WHEN p.worker_id IS NOT NULL THEN 'worker' ELSE 'account' END AS scope,
           i.requested_amount AS requestedAmount,
           i.consumed_amount AS consumedAmount
      FROM capacity_reservations r
      JOIN capacity_reservation_items i ON i.reservation_id = r.id
      JOIN capacity_pools p ON p.id = i.capacity_pool_id
     WHERE r.assignment_id = ?
     ORDER BY p.resource_type
  `).bind(assignment.id).all<{
    poolId: string;
    resourceType: string;
    unit: string;
    accountingMode: "measured" | "commitment";
    scope: "worker" | "account";
    requestedAmount: number;
    consumedAmount: number;
  }>();

  const resources = (result.results ?? []).map((row) => ({
    ...row,
    requestedAmount: row.requestedAmount,
    consumedAmount: row.consumedAmount
  })).map((row) => ({
    poolId: row.poolId,
    resourceType: row.resourceType,
    unit: row.unit,
    accountingMode: row.accountingMode,
    scope: row.scope,
    requestedAmount: row.requestedAmount,
    consumedAmount: row.consumedAmount
  }));

  if (resources.length === 0) throw new Error("source_assignment_has_no_capacity_resources");

  for (const resource of resources) {
    const amount = resource.accountingMode === "measured"
      ? resource.requestedAmount - resource.consumedAmount
      : resource.requestedAmount;
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > SAFE_INTEGER_MAX) {
      throw new Error("invalid_source_capacity_remainder");
    }
  }

  return { assignment, resources };
}

async function readCandidates(
  db: D1Database,
  sourceWorkerId: string,
  now: number
): Promise<CandidateWorker[]> {
  const result = await db.prepare(`
    SELECT w.id AS workerId, w.account_id AS accountId,
           a.status AS accountStatus, w.status AS workerStatus,
           w.last_heartbeat_at AS lastHeartbeatAt,
           w.last_service_check_at AS lastServiceCheckAt,
           w.last_service_success_at AS lastServiceSuccessAt,
           w.consecutive_heartbeat_failures AS heartbeatFailures,
           w.consecutive_service_failures AS serviceFailures,
           (SELECT COUNT(*) FROM worker_assignments wa
             WHERE wa.account_id = w.account_id AND wa.status = 'active') AS activeAssignments
      FROM workers w
      JOIN cloudflare_accounts a ON a.id = w.account_id
     WHERE w.id != ?
     ORDER BY w.id
  `).bind(sourceWorkerId).all<CandidateWorker>();

  return (result.results ?? []).map((row) => ({
    ...row,
    lastHeartbeatAt: row.lastHeartbeatAt ?? null,
    lastServiceCheckAt: row.lastServiceCheckAt ?? null,
    lastServiceSuccessAt: row.lastServiceSuccessAt ?? null,
    activeAssignments: Number(row.activeAssignments)
  }));
}

async function readCandidatePools(
  db: D1Database,
  worker: CandidateWorker,
  resource: SourceResource
): Promise<CandidatePool[]> {
  const scopeColumn = resource.scope === "worker" ? "worker_id" : "account_id";
  const otherScopeNull = resource.scope === "worker" ? "account_id IS NULL" : "worker_id IS NULL";
  const scopeValue = resource.scope === "worker" ? worker.workerId : worker.accountId;
  const result = await db.prepare(`
    SELECT id, resource_type AS resourceType, unit,
           accounting_mode AS accountingMode,
           operational_limit AS operationalLimit,
           consumed_amount AS consumedAmount,
           committed_amount AS committedAmount,
           reserved_amount AS reservedAmount,
           is_over_capacity AS isOverCapacity,
           CASE WHEN worker_id IS NOT NULL THEN 0 ELSE 1 END AS scopeRank
      FROM capacity_pools
     WHERE resource_type = ? AND unit = ? AND accounting_mode = ?
       AND ${scopeColumn} = ? AND ${otherScopeNull}
  `).bind(
    resource.resourceType, resource.unit, resource.accountingMode, scopeValue
  ).all<CandidatePool>();

  return result.results ?? [];
}

async function evaluateCandidate(
  db: D1Database,
  worker: CandidateWorker,
  resources: SourceResource[],
  input: WorkerFailoverRequest
): Promise<EvaluatedCandidate> {
  const now = input.requestedAt;
  if (worker.workerStatus !== "active") {
    return { worker, pools: [], headroomScoreBps: 0, rejectionReason: "worker_not_active" };
  }
  if (worker.accountStatus !== "active") {
    return { worker, pools: [], headroomScoreBps: 0, rejectionReason: "account_not_active" };
  }
  if (!isFresh(worker.lastHeartbeatAt, now, input.freshness.maxHeartbeatAgeMs) ||
      !isFresh(worker.lastServiceCheckAt, now, input.freshness.maxServiceCheckAgeMs) ||
      !isFresh(worker.lastServiceSuccessAt, now, input.freshness.maxServiceSuccessAgeMs) ||
      worker.heartbeatFailures > 0 || worker.serviceFailures > 0) {
    return { worker, pools: [], headroomScoreBps: 0, rejectionReason: "health_evidence_stale_or_failing" };
  }

  const pools: EvaluatedCandidate["pools"] = [];
  for (const resource of resources) {
    const amount = resource.accountingMode === "measured"
      ? resource.requestedAmount - resource.consumedAmount
      : resource.requestedAmount;
    if (amount === 0) continue;

    const availablePools = await readCandidatePools(db, worker, resource);
    let selected: EvaluatedCandidate["pools"][number] | null = null;
    let rejection: string | null = "matching_capacity_pool_missing";

    for (const pool of availablePools) {
      if (pool.operationalLimit == null ||
          !Number.isSafeInteger(pool.operationalLimit) ||
          pool.operationalLimit < 0) {
        rejection = "capacity_limit_unknown_or_invalid";
        continue;
      }
      if (pool.isOverCapacity !== 0) {
        rejection = "capacity_pool_over_capacity";
        continue;
      }
      const occupied = pool.accountingMode === "measured"
        ? pool.consumedAmount + pool.reservedAmount
        : pool.committedAmount + pool.reservedAmount;
      if (!Number.isSafeInteger(occupied) || occupied < 0) {
        rejection = "capacity_projection_invalid";
        continue;
      }
      const headroom = pool.operationalLimit - occupied;
      if (headroom < amount) {
        rejection = "insufficient_capacity_headroom";
        continue;
      }
      const headroomBps = Math.floor((headroom * 10_000) / pool.operationalLimit);
      selected = { resource, pool, amount, headroom, headroomBps };
      break;
    }

    if (!selected) {
      return { worker, pools, headroomScoreBps: 0, rejectionReason: rejection };
    }
    pools.push(selected);
  }

  if (pools.length === 0) {
    return { worker, pools, headroomScoreBps: 0, rejectionReason: "no_remaining_capacity_required" };
  }

  return {
    worker,
    pools,
    headroomScoreBps: Math.min(...pools.map((item) => item.headroomBps)),
    rejectionReason: null
  };
}

function candidateDetails(candidate: EvaluatedCandidate, now: number): string {
  return JSON.stringify({
    healthBasis: "freshness_proxy_not_historical_quality",
    heartbeatAgeMs: candidate.worker.lastHeartbeatAt === null ? null : now - candidate.worker.lastHeartbeatAt,
    serviceCheckAgeMs: candidate.worker.lastServiceCheckAt === null ? null : now - candidate.worker.lastServiceCheckAt,
    serviceSuccessAgeMs: candidate.worker.lastServiceSuccessAt === null ? null : now - candidate.worker.lastServiceSuccessAt,
    minimumHeadroomBps: candidate.headroomScoreBps,
    accountActiveAssignments: candidate.worker.activeAssignments,
    pools: candidate.pools.map((item) => ({
      resourceType: item.resource.resourceType,
      unit: item.resource.unit,
      accountingMode: item.resource.accountingMode,
      capacityPoolId: item.pool.id,
      requestedAmount: item.amount,
      headroom: item.headroom,
      headroomBps: item.headroomBps,
      scope: item.resource.scope
    }))
  });
}

async function buildAccountingEvent(
  db: D1Database,
  eventId: string,
  eventKey: string,
  pool: CandidatePool,
  reservationId: string,
  itemId: string,
  assignmentId: string,
  eventType: "reserve" | "commit",
  amount: number,
  now: number
): Promise<D1PreparedStatement> {
  const isCommit = eventType === "commit";
  const deltaReserved = isCommit ? -amount : amount;
  const deltaCommitted = isCommit ? amount : 0;
  return db.prepare(`
    INSERT INTO capacity_accounting_events (
      id, capacity_pool_id, reservation_id, reservation_item_id,
      assignment_id, observation_id, event_type, accounting_mode, unit,
      delta_reserved_amount, delta_consumed_amount, delta_committed_amount,
      delta_released_amount, delta_overage_amount, idempotency_key,
      occurred_at, recorded_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, ?, 0, 0, ?, ?, ?, ?)
  `).bind(
    eventId, pool.id, reservationId, itemId, assignmentId,
    eventType, pool.accountingMode, pool.unit,
    deltaReserved, deltaCommitted, eventKey, now, now,
    JSON.stringify({ source: "worker_failover_runtime", eventType })
  );
}

async function executeCandidate(
  db: D1Database,
  input: WorkerFailoverRequest,
  source: SourceAssignment,
  candidate: EvaluatedCandidate,
  ids: { decisionId: string; assignmentId: string; reservationId: string; now: number },
  evaluated: EvaluatedCandidate[]
): Promise<WorkerFailoverResult> {
  const { decisionId, assignmentId, reservationId, now } = ids;
  const generation = source.nextGeneration;
  const statements: D1PreparedStatement[] = [];

  statements.push(db.prepare(`
    INSERT INTO worker_selection_decisions (
      id, operation_type, subscription_id, selected_worker_id, selected_account_id,
      decision_reason, algorithm_version, capacity_policy_version, created_at
    ) VALUES (?, 'failover', ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    decisionId, source.subscriptionId, candidate.worker.workerId, candidate.worker.accountId,
    input.reasonCode, ALGORITHM_VERSION, CAPACITY_POLICY_VERSION, now
  ));

  const rankedEligible = evaluated.filter((entry) => entry.rejectionReason === null).sort(compareCandidates);
  for (const item of evaluated) {
    const eligible = item.rejectionReason === null;
    const rank = eligible
      ? rankedEligible.findIndex((entry) => entry.worker.workerId === item.worker.workerId) + 1
      : null;
    const candidateId = await stableId("candidate", `${decisionId}:${item.worker.workerId}`);
    statements.push(db.prepare(`
      INSERT INTO worker_selection_candidates (
        id, decision_id, worker_id, eligibility_status, rejection_reason,
        ranking_score, ranking_details_json, candidate_rank, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
    `).bind(
      candidateId, decisionId, item.worker.workerId,
      eligible ? "eligible" : "rejected",
      item.rejectionReason,
      candidateDetails(item, now),
      rank,
      now
    ));
  }

  statements.push(db.prepare(`
    INSERT INTO worker_assignments (
      id, subscription_id, worker_id, account_id, generation, status,
      operation_type, idempotency_key, created_at, provisioning_started_at,
      created_by_decision_id
    ) VALUES (?, ?, ?, ?, ?, 'provisioning', 'failover', ?, ?, ?, ?)
  `).bind(
    assignmentId, source.subscriptionId, candidate.worker.workerId,
    candidate.worker.accountId, generation, `${input.idempotencyKey}:assignment`,
    now, now, decisionId
  ));

  statements.push(db.prepare(`
    INSERT INTO capacity_reservations (
      id, operation_type, subscription_id, assignment_id, decision_id,
      idempotency_key, status, expires_at, created_at, updated_at
    ) VALUES (?, 'failover', ?, ?, ?, ?, 'pending', NULL, ?, ?)
  `).bind(
    reservationId, source.subscriptionId, assignmentId, decisionId,
    `${input.idempotencyKey}:reservation`, now, now
  ));

  for (const item of candidate.pools) {
    const itemId = await stableId("capitem", `${reservationId}:${item.pool.id}`);
    statements.push(db.prepare(`
      INSERT INTO capacity_reservation_items (
        id, reservation_id, capacity_pool_id, requested_amount, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).bind(itemId, reservationId, item.pool.id, item.amount, now));

    const reserveId = await stableId("capevent", `${reservationId}:${item.pool.id}:reserve`);
    statements.push(await buildAccountingEvent(
      db, reserveId, `${input.idempotencyKey}:reserve:${item.pool.id}`,
      item.pool, reservationId, itemId, assignmentId, "reserve", item.amount, now
    ));

    if (item.pool.accountingMode === "commitment") {
      const commitId = await stableId("capevent", `${reservationId}:${item.pool.id}:commit`);
      statements.push(await buildAccountingEvent(
        db, commitId, `${input.idempotencyKey}:commit:${item.pool.id}`,
        item.pool, reservationId, itemId, assignmentId, "commit", item.amount, now
      ));
    }
  }

  statements.push(db.prepare(`
    UPDATE capacity_reservations
       SET status = 'committed', updated_at = ?
     WHERE id = ? AND status = 'pending'
  `).bind(now, reservationId));

  if (["active", "draining"].includes(source.status)) {
    statements.push(db.prepare(`
      UPDATE worker_assignments
         SET status = 'failed', ended_at = ?, failure_code = ?,
             failure_detail = 'Replaced by atomic failover'
       WHERE id = ? AND status IN ('active', 'draining')
    `).bind(now, input.reasonCode, source.id));
  }

  statements.push(db.prepare(`
    UPDATE worker_assignments
       SET status = 'active', activated_at = ?
     WHERE id = ? AND status = 'provisioning'
  `).bind(now, assignmentId));

  const notificationId = await stableId("failover-notification", decisionId);
  statements.push(buildWorkerFailoverOutboxInsert(db, {
    id: notificationId,
    eventType: "worker.failover.completed",
    decisionId,
    assignmentId,
    idempotencyKey: `${decisionId}:admin-notification:v1`,
    createdAt: now,
    payload: {
      event: "worker.failover.completed",
      decision_id: decisionId,
      subscription_id: source.subscriptionId,
      source_assignment_id: source.id,
      source_worker_id: source.workerId,
      source_account_id: source.accountId,
      target_assignment_id: assignmentId,
      target_worker_id: candidate.worker.workerId,
      target_account_id: candidate.worker.accountId,
      reason_code: input.reasonCode,
      generation
    }
  }));

  await db.batch(statements);

  return {
    status: "activated",
    decisionId,
    assignmentId,
    reservationId,
    workerId: candidate.worker.workerId,
    accountId: candidate.worker.accountId
  };
}

function compareCandidates(a: EvaluatedCandidate, b: EvaluatedCandidate): number {
  return (b.worker.lastServiceSuccessAt ?? 0) - (a.worker.lastServiceSuccessAt ?? 0) ||
    (b.worker.lastServiceCheckAt ?? 0) - (a.worker.lastServiceCheckAt ?? 0) ||
    (b.headroomScoreBps - a.headroomScoreBps) ||
    (a.worker.activeAssignments - b.worker.activeAssignments) ||
    a.worker.workerId.localeCompare(b.worker.workerId);
}

export async function requestWorkerFailover(
  env: FailoverRuntimeEnv,
  input: WorkerFailoverRequest
): Promise<WorkerFailoverResult> {
  assertRequest(input);
  const db = env.DB;
  const decisionId = await stableId("failover", input.idempotencyKey);
  const existing = await readExistingResult(db, decisionId);
  if (existing) return existing;

  const { assignment: source, resources } = await readSource(db, input);
  const workers = await readCandidates(db, source.workerId, input.requestedAt);
  const evaluated: EvaluatedCandidate[] = [];
  for (const worker of workers) {
    evaluated.push(await evaluateCandidate(db, worker, resources, input));
  }

  const eligible = evaluated.filter((candidate) => candidate.rejectionReason === null)
    .sort(compareCandidates);

  if (eligible.length === 0) {
    const statements: D1PreparedStatement[] = [
      db.prepare(`
        INSERT INTO worker_selection_decisions (
          id, operation_type, subscription_id, selected_worker_id, selected_account_id,
          decision_reason, algorithm_version, capacity_policy_version, created_at
        ) VALUES (?, 'failover', ?, NULL, NULL, ?, ?, ?, ?)
      `).bind(
        decisionId, source.subscriptionId, "no_eligible_candidate",
        ALGORITHM_VERSION, CAPACITY_POLICY_VERSION, input.requestedAt
      )
    ];

    for (const item of evaluated) {
      const candidateId = await stableId("candidate", `${decisionId}:${item.worker.workerId}`);
      statements.push(db.prepare(`
        INSERT INTO worker_selection_candidates (
          id, decision_id, worker_id, eligibility_status, rejection_reason,
          ranking_score, ranking_details_json, candidate_rank, created_at
        ) VALUES (?, ?, ?, 'rejected', ?, NULL, ?, NULL, ?)
      `).bind(
        candidateId, decisionId, item.worker.workerId,
        item.rejectionReason ?? "candidate_not_selected",
        candidateDetails(item, input.requestedAt), input.requestedAt
      ));
    }
    const notificationId = await stableId("failover-notification", decisionId);
    statements.push(buildWorkerFailoverOutboxInsert(db, {
      id: notificationId,
      eventType: "worker.failover.no_candidate",
      decisionId,
      assignmentId: null,
      idempotencyKey: `${decisionId}:admin-notification:v1`,
      createdAt: input.requestedAt,
      payload: {
        event: "worker.failover.no_candidate",
        decision_id: decisionId,
        subscription_id: source.subscriptionId,
        source_assignment_id: source.id,
        source_worker_id: source.workerId,
        source_account_id: source.accountId,
        reason_code: input.reasonCode,
        candidate_count: evaluated.length,
        rejected_candidate_count: evaluated.length
      }
    }));
    await db.batch(statements);
    return { status: "no_candidate", decisionId, reason: "no_eligible_worker" };
  }

  const assignmentId = await stableId("assignment", input.idempotencyKey);
  const reservationId = await stableId("reservation", input.idempotencyKey);
  let lastError: unknown;

  while (true) {
    const candidate = evaluated
      .filter((item) => item.rejectionReason === null)
      .sort(compareCandidates)[0];
    if (!candidate) break;

    try {
      return await executeCandidate(
        db, input, source, candidate,
        { decisionId, assignmentId, reservationId, now: input.requestedAt },
        evaluated
      );
    } catch (error) {
      const reconciled = await readExistingResult(db, decisionId);
      if (reconciled) return reconciled;
      lastError = error;
      const refreshed = await evaluateCandidate(db, candidate.worker, resources, input);
      if (refreshed.rejectionReason === null) throw error;
      const index = evaluated.findIndex(
        (item) => item.worker.workerId === candidate.worker.workerId
      );
      if (index >= 0) evaluated[index] = refreshed;
    }
  }

  if (lastError) throw lastError;
  return { status: "no_candidate", decisionId, reason: "candidates_changed_during_selection" };
}
