export interface CommerceProvisioningIntakeOptions {
  now: number;
  eventId?: string;
  leaseMs?: number;
  maxAttempts?: number;
  baseRetryMs?: number;
  maxRetryMs?: number;
}

export type CommerceProvisioningIntakeResult =
  | { status: "idle" }
  | {
      status: "accepted";
      eventId: string;
      orderId: string;
      subscriptionIds: string[];
      jobIds: string[];
      attemptCount: number;
    }
  | { status: "retry_scheduled"; eventId: string; attemptCount: number; availableAt: number }
  | { status: "dead_lettered"; eventId: string; attemptCount: number }
  | { status: "lease_lost"; eventId: string };

interface ClaimedCommerceEvent {
  id: string;
  aggregateId: string;
  payloadJson: string;
  attemptCount: number;
}

interface CommerceOrderRow {
  id: string;
  customerUserId: string;
  status: string;
  paidAt: number | null;
}

interface CommerceOrderItemRow {
  id: string;
  customerUserId: string;
  quotaBytes: number;
  durationSeconds: number;
}

function retryDelay(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * (2 ** Math.min(Math.max(attempt - 1, 0), 20)));
}

function safeErrorCode(error: unknown): string {
  const candidate = error instanceof Error ? error.message : "commerce_intake_failed";
  const normalized = candidate.toLowerCase().replace(/[^a-z0-9_.-]/g, "_").slice(0, 80);
  return normalized || "commerce_intake_failed";
}

async function stableId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  const hex = Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return prefix + hex.slice(0, 40);
}

/**
 * Converts one paid-order outbox event into one pending subscription and one
 * durable job per immutable order-item snapshot. D1 batch atomicity guarantees
 * that subscriptions, jobs, the order transition and event ACK commit together.
 * No Worker allocation, credential issuance, Telegram delivery or Cloudflare
 * API call occurs here.
 */
export async function intakeNextCommerceProvisioningEvent(
  db: D1Database,
  options: CommerceProvisioningIntakeOptions
): Promise<CommerceProvisioningIntakeResult> {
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
    throw new Error("invalid_commerce_intake_options");
  }

  const lockToken = crypto.randomUUID();
  const claimed = await db.prepare(`
    UPDATE outbox_events
       SET status = 'processing',
           attempt_count = attempt_count + 1,
           claimed_at = ?,
           locked_until = ?,
           lock_token = ?,
           ack_lock_token = NULL
     WHERE id = (
       SELECT id FROM outbox_events
        WHERE event_type = 'subscription.provision.requested'
          AND (? IS NULL OR id = ?)
          AND ((status IN ('pending','retry') AND available_at <= ?)
            OR (status = 'processing' AND locked_until <= ?))
        ORDER BY available_at ASC, created_at ASC, id ASC
        LIMIT 1
     )
       AND ((status IN ('pending','retry') AND available_at <= ?)
         OR (status = 'processing' AND locked_until <= ?))
    RETURNING id, aggregate_id AS aggregateId, payload_json AS payloadJson,
              attempt_count AS attemptCount
  `).bind(now, now + leaseMs, lockToken, options.eventId ?? null, options.eventId ?? null, now, now, now, now)
    .first<ClaimedCommerceEvent>();

  if (!claimed) return { status: "idle" };

  try {
    const payload: unknown = JSON.parse(claimed.payloadJson);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("commerce_event_payload_invalid");
    }
    const eventPayload = payload as Record<string, unknown>;
    if (eventPayload.order_id !== claimed.aggregateId ||
        typeof eventPayload.customer_user_id !== "string" ||
        eventPayload.customer_user_id.length === 0) {
      throw new Error("commerce_event_identity_mismatch");
    }

    const order = await db.prepare(`
      SELECT id, customer_user_id AS customerUserId, status, paid_at AS paidAt
        FROM orders WHERE id = ?
    `).bind(claimed.aggregateId).first<CommerceOrderRow>();

    if (!order || order.customerUserId !== eventPayload.customer_user_id ||
        !["paid", "provisioning"].includes(order.status) || order.paidAt === null) {
      throw new Error("commerce_order_not_intake_ready");
    }

    const items = await db.prepare(`
      SELECT id, customer_user_id AS customerUserId,
             snapshot_quota_bytes AS quotaBytes,
             snapshot_duration_seconds AS durationSeconds
        FROM order_items WHERE order_id = ? ORDER BY id
    `).bind(order.id).all<CommerceOrderItemRow>();

    if (!items.results?.length ||
        items.results.some(item => item.customerUserId !== order.customerUserId ||
          !Number.isSafeInteger(item.quotaBytes) || item.quotaBytes <= 0 ||
          !Number.isSafeInteger(item.durationSeconds) || item.durationSeconds <= 0)) {
      throw new Error("commerce_order_items_invalid");
    }

    const prepared: Array<{
      subscriptionId: string;
      jobId: string;
      item: CommerceOrderItemRow;
    }> = [];
    for (const item of items.results) {
      prepared.push({
        subscriptionId: await stableId("sub_", "commerce-subscription:v1:" + item.id),
        jobId: await stableId("cpj_", "commerce-provisioning-job:v1:" + claimed.id + ":" + item.id),
        item
      });
    }

    // Detect any pre-existing row that conflicts with the deterministic identities
    // before entering the atomic write batch. This keeps post-commit code read-only.
    for (const entry of prepared) {
      const [existingSubscription, existingJob] = await Promise.all([
        db.prepare("SELECT id, customer_user_id, quota_bytes FROM subscriptions WHERE order_item_id = ?")
          .bind(entry.item.id).first<{ id: string; customer_user_id: string; quota_bytes: number }>(),
        db.prepare("SELECT id, order_id, subscription_id, outbox_event_id FROM commerce_provisioning_jobs WHERE order_item_id = ?")
          .bind(entry.item.id).first<{ id: string; order_id: string; subscription_id: string; outbox_event_id: string }>()
      ]);
      if ((existingSubscription && (
            existingSubscription.id !== entry.subscriptionId ||
            existingSubscription.customer_user_id !== order.customerUserId ||
            existingSubscription.quota_bytes !== entry.item.quotaBytes
          )) ||
          (existingJob && (
            existingJob.id !== entry.jobId || existingJob.order_id !== order.id ||
            existingJob.subscription_id !== entry.subscriptionId ||
            existingJob.outbox_event_id !== claimed.id
          ))) {
        throw new Error("commerce_intake_persistence_conflict");
      }
    }

    const statements: D1PreparedStatement[] = [];
    for (const entry of prepared) {
      statements.push(db.prepare(`
        INSERT OR IGNORE INTO subscriptions (
          id, customer_user_id, order_item_id, status, quota_bytes,
          used_bytes, reserved_bytes, starts_at, expires_at, activated_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, 'pending_provision', ?, 0, 0, NULL, NULL, NULL, ?, ?)
      `).bind(
        entry.subscriptionId, order.customerUserId, entry.item.id,
        entry.item.quotaBytes, now, now
      ));
      statements.push(db.prepare(`
        INSERT OR IGNORE INTO commerce_provisioning_jobs (
          id, order_id, order_item_id, subscription_id, outbox_event_id,
          idempotency_key, status, attempt_count, available_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?)
      `).bind(
        entry.jobId, order.id, entry.item.id, entry.subscriptionId,
        claimed.id, "commerce-provision:v1:" + entry.item.id,
        now, now, now
      ));
    }

    statements.push(db.prepare(`
      UPDATE orders
         SET status = CASE WHEN status = 'paid' THEN 'provisioning' ELSE status END,
             provisioning_deadline_at = COALESCE(provisioning_deadline_at, paid_at + 86400000)
       WHERE id = ? AND status IN ('paid','provisioning')
    `).bind(order.id));

    statements.push(db.prepare(`
      UPDATE outbox_events
         SET status = 'delivered', delivered_at = ?,
             ack_lock_token = lock_token, locked_until = NULL,
             lock_token = NULL, claimed_at = NULL, last_error_code = NULL
       WHERE id = ? AND status = 'processing' AND lock_token = ?
    `).bind(now, claimed.id, lockToken));

    const results = await db.batch(statements);
    const ack = results[results.length - 1];
    if (ack.meta.changes !== 1) {
      return { status: "lease_lost", eventId: claimed.id };
    }

    return {
      status: "accepted",
      eventId: claimed.id,
      orderId: order.id,
      subscriptionIds: prepared.map(entry => entry.subscriptionId),
      jobIds: prepared.map(entry => entry.jobId),
      attemptCount: claimed.attemptCount
    };
  } catch (error) {
    const dead = claimed.attemptCount >= maxAttempts;
    const availableAt = now + retryDelay(claimed.attemptCount, baseRetryMs, maxRetryMs);
    const update = await db.prepare(`
      UPDATE outbox_events
         SET status = ?, available_at = ?, locked_until = NULL,
             lock_token = NULL, claimed_at = NULL, last_error_code = ?
       WHERE id = ? AND status = 'processing' AND lock_token = ?
    `).bind(
      dead ? "dead" : "retry", availableAt, safeErrorCode(error),
      claimed.id, lockToken
    ).run();

    if (update.meta.changes !== 1) return { status: "lease_lost", eventId: claimed.id };
    return dead
      ? { status: "dead_lettered", eventId: claimed.id, attemptCount: claimed.attemptCount }
      : { status: "retry_scheduled", eventId: claimed.id, attemptCount: claimed.attemptCount, availableAt };
  }
}
