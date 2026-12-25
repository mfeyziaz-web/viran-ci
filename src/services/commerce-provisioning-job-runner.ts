export interface CommerceProvisioningJobRunnerOptions {
  now: number;
  jobId?: string;
  leaseMs?: number;
}

export interface ClaimedCommerceProvisioningJob {
  id: string;
  orderId: string;
  orderItemId: string;
  subscriptionId: string;
  outboxEventId: string;
  attemptCount: number;
  lockToken: string;
  lockedUntil: number;
  customerUserId: string;
  subscriptionStatus: string;
  quotaBytes: number;
  snapshotDurationSeconds: number;
  orderStatus: string;
}

export type ClaimCommerceProvisioningJobResult =
  | { status: "idle" }
  | { status: "claimed"; job: ClaimedCommerceProvisioningJob }
  | { status: "lease_lost"; jobId: string };

export type SettleCommerceProvisioningJobResult =
  | { status: "completed"; jobId: string }
  | { status: "retry_scheduled"; jobId: string; availableAt: number; attemptCount: number }
  | { status: "dead_lettered"; jobId: string; attemptCount: number }
  | { status: "not_ready"; jobId: string }
  | { status: "lease_lost"; jobId: string };

function retryDelay(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * (2 ** Math.min(Math.max(attempt - 1, 0), 20)));
}

function validRunnerOptions(options: CommerceProvisioningJobRunnerOptions): boolean {
  return Number.isSafeInteger(options.now) && options.now >= 0 &&
    Number.isSafeInteger(options.leaseMs ?? 30_000) && (options.leaseMs ?? 30_000) > 0;
}

/**
 * Claims one durable job using a fenced lease. Expired processing leases can
 * be reclaimed with a new lock token; a stale runner cannot settle that lease.
 * This function performs no external calls or provisioning side effects.
 */
export async function claimNextCommerceProvisioningJob(
  db: D1Database,
  options: CommerceProvisioningJobRunnerOptions
): Promise<ClaimCommerceProvisioningJobResult> {
  if (!validRunnerOptions(options)) throw new Error("invalid_commerce_job_runner_options");
  const now = options.now;
  const leaseMs = options.leaseMs ?? 30_000;
  const lockToken = crypto.randomUUID();

  const claimed = await db.prepare(`
    UPDATE commerce_provisioning_jobs
       SET status = 'processing',
           attempt_count = attempt_count + 1,
           claimed_at = ?,
           locked_until = ?,
           lock_token = ?,
           updated_at = ?
     WHERE id = (
       SELECT id FROM commerce_provisioning_jobs
        WHERE (? IS NULL OR id = ?)
          AND ((status IN ('queued','retry') AND available_at <= ?)
            OR (status = 'processing' AND locked_until <= ?))
        ORDER BY available_at ASC, created_at ASC, id ASC
        LIMIT 1
     )
       AND ((status IN ('queued','retry') AND available_at <= ?)
         OR (status = 'processing' AND locked_until <= ?))
    RETURNING id, attempt_count AS attemptCount
  `).bind(
    now, now + leaseMs, lockToken, now,
    options.jobId ?? null, options.jobId ?? null,
    now, now, now, now
  ).first<{ id: string; attemptCount: number }>();

  if (!claimed) return { status: "idle" };

  const job = await db.prepare(`
    SELECT j.id, j.order_id AS orderId, j.order_item_id AS orderItemId,
           j.subscription_id AS subscriptionId, j.outbox_event_id AS outboxEventId,
           j.attempt_count AS attemptCount, j.lock_token AS lockToken,
           j.locked_until AS lockedUntil,
           s.customer_user_id AS customerUserId, s.status AS subscriptionStatus,
           s.quota_bytes AS quotaBytes,
           i.snapshot_duration_seconds AS snapshotDurationSeconds,
           o.status AS orderStatus
      FROM commerce_provisioning_jobs j
      JOIN subscriptions s ON s.id = j.subscription_id
      JOIN order_items i ON i.id = j.order_item_id
      JOIN orders o ON o.id = j.order_id
     WHERE j.id = ? AND j.status = 'processing' AND j.lock_token = ?
  `).bind(claimed.id, lockToken).first<ClaimedCommerceProvisioningJob>();

  if (!job) return { status: "lease_lost", jobId: claimed.id };
  return { status: "claimed", job };
}

/**
 * Completes a job only after the subscription, active Worker assignment and
 * active credential have all been committed. A runner cannot mark a job done
 * merely because an external API returned success.
 */
export async function completeCommerceProvisioningJob(
  db: D1Database,
  input: { jobId: string; lockToken: string; now: number }
): Promise<SettleCommerceProvisioningJobResult> {
  if (!input.jobId || !input.lockToken ||
      !Number.isSafeInteger(input.now) || input.now < 0) {
    throw new Error("invalid_commerce_job_completion");
  }

  const result = await db.prepare(`
    UPDATE commerce_provisioning_jobs
       SET status = 'completed', completed_at = ?,
           locked_until = NULL, lock_token = NULL, claimed_at = NULL,
           updated_at = ?, last_error_code = NULL
     WHERE id = ? AND status = 'processing' AND lock_token = ?
       AND locked_until > ?
       AND EXISTS (
         SELECT 1
           FROM subscriptions s
           JOIN worker_assignments a
             ON a.subscription_id = s.id AND a.status = 'active'
           JOIN subscription_credentials c
             ON c.subscription_id = s.id
            AND c.assignment_id = a.id
            AND c.worker_id = a.worker_id
            AND c.status = 'active'
          WHERE s.id = commerce_provisioning_jobs.subscription_id
            AND s.status = 'active'
            AND s.starts_at IS NOT NULL AND s.expires_at > ?
       )
  `).bind(input.now, input.now, input.jobId, input.lockToken, input.now, input.now).run();

  if ((result.meta.changes ?? 0) === 1) return { status: "completed", jobId: input.jobId };

  const stillOwned = await db.prepare(`
    SELECT 1 AS owned FROM commerce_provisioning_jobs
     WHERE id = ? AND status = 'processing' AND lock_token = ?
       AND locked_until > ?
  `).bind(input.jobId, input.lockToken, input.now).first<{ owned: number }>();
  return stillOwned
    ? { status: "not_ready", jobId: input.jobId }
    : { status: "lease_lost", jobId: input.jobId };
}

/**
 * Releases a claimed job for exponential retry, or dead-letters it after the
 * configured attempt limit. Only the current lease owner may settle the job.
 */
export async function retryCommerceProvisioningJob(
  db: D1Database,
  input: {
    jobId: string;
    lockToken: string;
    now: number;
    errorCode: string;
    maxAttempts?: number;
    baseRetryMs?: number;
    maxRetryMs?: number;
  }
): Promise<SettleCommerceProvisioningJobResult> {
  const maxAttempts = input.maxAttempts ?? 8;
  const baseRetryMs = input.baseRetryMs ?? 5_000;
  const maxRetryMs = input.maxRetryMs ?? 60 * 60 * 1_000;
  if (!input.jobId || !input.lockToken ||
      !Number.isSafeInteger(input.now) || input.now < 0 ||
      !/^[a-z0-9_.-]{1,80}$/.test(input.errorCode) ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(baseRetryMs) || baseRetryMs < 1 ||
      !Number.isSafeInteger(maxRetryMs) || maxRetryMs < baseRetryMs) {
    throw new Error("invalid_commerce_job_retry");
  }

  const current = await db.prepare(`
    SELECT attempt_count AS attemptCount FROM commerce_provisioning_jobs
     WHERE id = ? AND status = 'processing' AND lock_token = ?
       AND locked_until > ?
  `).bind(input.jobId, input.lockToken, input.now).first<{ attemptCount: number }>();
  if (!current) return { status: "lease_lost", jobId: input.jobId };

  const dead = current.attemptCount >= maxAttempts;
  const availableAt = input.now + retryDelay(current.attemptCount, baseRetryMs, maxRetryMs);
  const result = await db.prepare(`
    UPDATE commerce_provisioning_jobs
       SET status = ?, available_at = ?, locked_until = NULL,
           lock_token = NULL, claimed_at = NULL, updated_at = ?,
           last_error_code = ?
     WHERE id = ? AND status = 'processing' AND lock_token = ?
       AND locked_until > ?
       AND attempt_count = ?
  `).bind(
    dead ? "dead" : "retry", availableAt, input.now, input.errorCode,
    input.jobId, input.lockToken, input.now, current.attemptCount
  ).run();

  if ((result.meta.changes ?? 0) !== 1) return { status: "lease_lost", jobId: input.jobId };
  return dead
    ? { status: "dead_lettered", jobId: input.jobId, attemptCount: current.attemptCount }
    : {
        status: "retry_scheduled", jobId: input.jobId,
        availableAt, attemptCount: current.attemptCount
      };
}
