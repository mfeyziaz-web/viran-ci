import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { dispatchNextWorkerFailoverNotification } from "../src/services/worker-failover-outbox";

async function enqueueNoCandidate(now: number) {
  const suffix = crypto.randomUUID();
  const subscriptionId = `outbox-sub-${suffix}`;
  const decisionId = `outbox-decision-${suffix}`;
  const eventId = `outbox-event-${suffix}`;

  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO subscriptions (
        id, status, quota_bytes, used_bytes, reserved_bytes,
        starts_at, expires_at, activated_at, created_at, updated_at
      ) VALUES (?, 'active', 1000, 0, 0, ?, ?, ?, ?, ?)
    `).bind(subscriptionId, now - 1000, now + 86_400_000, now - 1000, now, now),
    env.DB.prepare(`
      INSERT INTO worker_selection_decisions (
        id, operation_type, subscription_id, selected_worker_id,
        selected_account_id, decision_reason, algorithm_version,
        capacity_policy_version, created_at
      ) VALUES (?, 'failover', ?, NULL, NULL, 'no_eligible_candidate', 'test-v1', 'test-v1', ?)
    `).bind(decisionId, subscriptionId, now),
    env.DB.prepare(`
      INSERT INTO worker_failover_outbox (
        id, event_type, decision_id, assignment_id, idempotency_key,
        payload_json, status, attempt_count, available_at, created_at
      ) VALUES (?, 'worker.failover.no_candidate', ?, NULL, ?, ?, 'pending', 0, ?, ?)
    `).bind(
      eventId, decisionId, `${decisionId}:admin-notification:v1`,
      JSON.stringify({
        event: "worker.failover.no_candidate",
        decision_id: decisionId,
        subscription_id: subscriptionId,
        reason_code: "worker_unhealthy"
      }),
      now, now
    )
  ]);

  return { eventId, decisionId, now };
}

describe("Worker failover notification outbox", () => {
  it("claims and acknowledges a notification only after delivery succeeds", async () => {
    const { eventId, now } = await enqueueNoCandidate(Date.now());
    const delivered: string[] = [];

    const result = await dispatchNextWorkerFailoverNotification(
      env.DB,
      async (notification) => {
        delivered.push(notification.idempotencyKey);
        expect(notification.eventType).toBe("worker.failover.no_candidate");
        expect(notification.payload.reason_code).toBe("worker_unhealthy");
      },
      { now }
    );

    expect(result).toMatchObject({ status: "delivered", eventId, attemptCount: 1 });
    expect(delivered).toHaveLength(1);

    const row = await env.DB.prepare(
      "SELECT status, attempt_count AS attemptCount, delivered_at AS deliveredAt FROM worker_failover_outbox WHERE id = ?"
    ).bind(eventId).first<{ status: string; attemptCount: number; deliveredAt: number | null }>();

    expect(row).toMatchObject({ status: "delivered", attemptCount: 1, deliveredAt: now });
  });

  it("retries delivery failures with bounded backoff and then succeeds", async () => {
    const { eventId, now } = await enqueueNoCandidate(Date.now());

    const failed = await dispatchNextWorkerFailoverNotification(
      env.DB,
      async () => { throw new Error("telegram_rate_limited"); },
      { now, baseRetryMs: 1_000, maxRetryMs: 10_000 }
    );
    expect(failed).toMatchObject({
      status: "retry_scheduled",
      eventId,
      attemptCount: 1,
      availableAt: now + 1_000
    });

    const tooEarly = await dispatchNextWorkerFailoverNotification(
      env.DB,
      async () => undefined,
      { now: now + 999, baseRetryMs: 1_000, maxRetryMs: 10_000 }
    );
    expect(tooEarly.status).toBe("idle");

    const recovered = await dispatchNextWorkerFailoverNotification(
      env.DB,
      async () => undefined,
      { now: now + 1_000, baseRetryMs: 1_000, maxRetryMs: 10_000 }
    );
    expect(recovered).toMatchObject({ status: "delivered", eventId, attemptCount: 2 });
  });

  it("reclaims an expired processing lease with a new lock token", async () => {
    const { eventId, now } = await enqueueNoCandidate(Date.now());
    await env.DB.prepare(`
      UPDATE worker_failover_outbox
         SET status = 'processing', attempt_count = 1,
             claimed_at = ?, locked_until = ?, lock_token = ?
       WHERE id = ? AND status = 'pending'
    `).bind(now, now + 500, "expired-lock-token", eventId).run();

    const result = await dispatchNextWorkerFailoverNotification(
      env.DB,
      async () => undefined,
      { now: now + 500 }
    );

    expect(result).toMatchObject({ status: "delivered", eventId, attemptCount: 2 });
  });

  it("moves an event to the dead-letter state after the configured attempt limit", async () => {
    const { eventId, now } = await enqueueNoCandidate(Date.now());
    const result = await dispatchNextWorkerFailoverNotification(
      env.DB,
      async () => { throw new Error("telegram_permanent_rejection"); },
      { now, maxAttempts: 1, baseRetryMs: 1_000, maxRetryMs: 1_000 }
    );

    expect(result).toMatchObject({ status: "dead_lettered", eventId, attemptCount: 1 });
    const row = await env.DB.prepare(
      "SELECT status, last_error_code AS errorCode FROM worker_failover_outbox WHERE id = ?"
    ).bind(eventId).first<{ status: string; errorCode: string | null }>();
    expect(row).toMatchObject({
      status: "dead",
      errorCode: "telegram_permanent_rejection"
    });
  });
});
