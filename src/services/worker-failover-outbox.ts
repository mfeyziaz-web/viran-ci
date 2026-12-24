export type WorkerFailoverNotificationType =
  | "worker.failover.completed"
  | "worker.failover.no_candidate";

export interface WorkerFailoverNotificationInput {
  id: string;
  eventType: WorkerFailoverNotificationType;
  decisionId: string;
  assignmentId: string | null;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export function buildWorkerFailoverOutboxInsert(
  db: D1Database,
  event: WorkerFailoverNotificationInput
): D1PreparedStatement {
  return db.prepare(`
    INSERT INTO worker_failover_outbox (
      id, event_type, decision_id, assignment_id, idempotency_key,
      payload_json, status, attempt_count, available_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
  `).bind(
    event.id,
    event.eventType,
    event.decisionId,
    event.assignmentId,
    event.idempotencyKey,
    JSON.stringify(event.payload),
    event.createdAt,
    event.createdAt
  );
}

export interface WorkerFailoverNotification {
  id: string;
  eventType: WorkerFailoverNotificationType;
  decisionId: string;
  assignmentId: string | null;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  attemptCount: number;
}

export interface NotificationDispatchOptions {
  now: number;
  leaseMs?: number;
  maxAttempts?: number;
  baseRetryMs?: number;
  maxRetryMs?: number;
}

export type NotificationDispatchResult =
  | { status: "idle" }
  | { status: "delivered"; eventId: string; attemptCount: number }
  | { status: "retry_scheduled"; eventId: string; attemptCount: number; availableAt: number }
  | { status: "dead_lettered"; eventId: string; attemptCount: number }
  | { status: "lease_lost"; eventId: string };

export type WorkerFailoverNotificationDelivery = (
  notification: WorkerFailoverNotification
) => Promise<void>;

interface ClaimedNotificationRow {
  id: string;
  eventType: WorkerFailoverNotificationType;
  decisionId: string;
  assignmentId: string | null;
  idempotencyKey: string;
  payloadJson: string;
  attemptCount: number;
}

function safeErrorCode(error: unknown): string {
  const candidate = error instanceof Error ? error.message : "notification_delivery_failed";
  const normalized = candidate.toLowerCase().replace(/[^a-z0-9_.-]/g, "_").slice(0, 80);
  return normalized || "notification_delivery_failed";
}

function retryDelay(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * (2 ** Math.min(Math.max(attempt - 1, 0), 20)));
}

/**
 * Claims and delivers at most one event. Delivery is at-least-once:
 * a process crash after external delivery but before acknowledgement may cause
 * the same event to be delivered again. The stable idempotencyKey is supplied
 * to the transport so downstream systems can deduplicate where supported.
 */
export async function dispatchNextWorkerFailoverNotification(
  db: D1Database,
  deliver: WorkerFailoverNotificationDelivery,
  options: NotificationDispatchOptions
): Promise<NotificationDispatchResult> {
  const now = options.now;
  const leaseMs = options.leaseMs ?? 30_000;
  const maxAttempts = options.maxAttempts ?? 8;
  const baseRetryMs = options.baseRetryMs ?? 5_000;
  const maxRetryMs = options.maxRetryMs ?? 60 * 60 * 1_000;

  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(leaseMs) || leaseMs < 1 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(baseRetryMs) || baseRetryMs < 1 ||
      !Number.isSafeInteger(maxRetryMs) || maxRetryMs < baseRetryMs) {
    throw new Error("invalid_notification_dispatch_options");
  }

  const lockToken = crypto.randomUUID();
  const claimed = await db.prepare(`
    UPDATE worker_failover_outbox
       SET status = 'processing',
           attempt_count = attempt_count + 1,
           claimed_at = ?,
           locked_until = ?,
           lock_token = ?,
           ack_lock_token = NULL
     WHERE id = (
       SELECT id
         FROM worker_failover_outbox
        WHERE (status IN ('pending','retry') AND available_at <= ?)
           OR (status = 'processing' AND locked_until <= ?)
        ORDER BY available_at ASC, created_at ASC, id ASC
        LIMIT 1
     )
       AND (
         (status IN ('pending','retry') AND available_at <= ?)
         OR (status = 'processing' AND locked_until <= ?)
       )
    RETURNING id, event_type AS eventType, decision_id AS decisionId,
              assignment_id AS assignmentId, idempotency_key AS idempotencyKey,
              payload_json AS payloadJson, attempt_count AS attemptCount
  `).bind(now, now + leaseMs, lockToken, now, now, now, now)
    .first<ClaimedNotificationRow>();

  if (!claimed) return { status: "idle" };

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(claimed.payloadJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("notification_payload_invalid");
    }
    payload = parsed as Record<string, unknown>;
  } catch {
    const availableAt = now + retryDelay(claimed.attemptCount, baseRetryMs, maxRetryMs);
    const dead = claimed.attemptCount >= maxAttempts;
    const update = await db.prepare(`
      UPDATE worker_failover_outbox
         SET status = ?, available_at = ?, locked_until = NULL,
             lock_token = NULL, claimed_at = NULL, last_error_code = ?
       WHERE id = ? AND status = 'processing' AND lock_token = ?
    `).bind(
      dead ? "dead" : "retry", availableAt,
      "notification_payload_invalid", claimed.id, lockToken
    ).run();
    if (update.meta.changes !== 1) return { status: "lease_lost", eventId: claimed.id };
    return dead
      ? { status: "dead_lettered", eventId: claimed.id, attemptCount: claimed.attemptCount }
      : { status: "retry_scheduled", eventId: claimed.id, attemptCount: claimed.attemptCount, availableAt };
  }

  const notification: WorkerFailoverNotification = {
    id: claimed.id,
    eventType: claimed.eventType,
    decisionId: claimed.decisionId,
    assignmentId: claimed.assignmentId,
    idempotencyKey: claimed.idempotencyKey,
    payload,
    attemptCount: claimed.attemptCount
  };

  try {
    await deliver(notification);
  } catch (error) {
    const dead = claimed.attemptCount >= maxAttempts;
    const availableAt = now + retryDelay(claimed.attemptCount, baseRetryMs, maxRetryMs);
    const update = await db.prepare(`
      UPDATE worker_failover_outbox
         SET status = ?, available_at = ?, locked_until = NULL,
             lock_token = NULL, claimed_at = NULL, last_error_code = ?
       WHERE id = ? AND status = 'processing' AND lock_token = ?
    `).bind(
      dead ? "dead" : "retry", availableAt, safeErrorCode(error), claimed.id, lockToken
    ).run();

    if (update.meta.changes !== 1) return { status: "lease_lost", eventId: claimed.id };
    return dead
      ? { status: "dead_lettered", eventId: claimed.id, attemptCount: claimed.attemptCount }
      : { status: "retry_scheduled", eventId: claimed.id, attemptCount: claimed.attemptCount, availableAt };
  }

  const acknowledged = await db.prepare(`
    UPDATE worker_failover_outbox
       SET status = 'delivered', delivered_at = ?,
           ack_lock_token = lock_token, locked_until = NULL,
           lock_token = NULL, claimed_at = NULL, last_error_code = NULL
     WHERE id = ? AND status = 'processing' AND lock_token = ?
  `).bind(now, claimed.id, lockToken).run();

  if (acknowledged.meta.changes !== 1) {
    return { status: "lease_lost", eventId: claimed.id };
  }
  return { status: "delivered", eventId: claimed.id, attemptCount: claimed.attemptCount };
}
