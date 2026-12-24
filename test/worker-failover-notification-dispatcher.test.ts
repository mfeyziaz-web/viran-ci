import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { dispatchWorkerFailoverNotificationBatch } from "../src/services/worker-failover-notification-dispatcher";

const now = Date.now();

async function seedRecipient() {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES ('dispatcher-admin', 'Admin', 'active', ?, ?)"
    ).bind(now, now),
    env.DB.prepare(`
      INSERT INTO user_identities (id, user_id, provider, provider_user_id, created_at)
      VALUES ('dispatcher-admin-telegram', 'dispatcher-admin', 'telegram', '987654321', ?)
    `).bind(now),
    env.DB.prepare(
      "INSERT INTO roles (id, code, name, created_at) VALUES ('dispatcher-admin-role', 'dispatcher_admin', 'Dispatcher admin', ?)"
    ).bind(now),
    env.DB.prepare(`
      INSERT INTO user_roles (id, user_id, role_id, assigned_at)
      VALUES ('dispatcher-admin-user-role', 'dispatcher-admin', 'dispatcher-admin-role', ?)
    `).bind(now),
    env.DB.prepare(`
      INSERT INTO role_permissions (role_id, permission_id, created_at)
      VALUES ('dispatcher-admin-role', 'perm_worker_failover_notify_v1', ?)
    `).bind(now)
  ]);
}

async function enqueueEvent() {
  const suffix = crypto.randomUUID();
  const subscriptionId = `dispatcher-sub-${suffix}`;
  const decisionId = `dispatcher-decision-${suffix}`;
  const eventId = `dispatcher-event-${suffix}`;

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
        subscription_id: subscriptionId,
        source_worker_id: "worker-old",
        reason_code: "worker_unhealthy",
        candidate_count: 0
      }),
      0, 0
    )
  ]);
  return eventId;
}

describe("Integrated worker failover notification dispatcher", () => {
  beforeEach(async () => {
    await env.DB.prepare(
      "UPDATE worker_failover_outbox SET available_at = ? WHERE status = 'pending'"
    ).bind(now + 86_400_000).run();
    await env.DB.prepare("DELETE FROM user_roles").run();
    await env.DB.prepare("DELETE FROM role_permissions").run();
    await env.DB.prepare("DELETE FROM user_identities").run();
    await env.DB.prepare("DELETE FROM roles").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  it("does not claim events when the Telegram secret is missing", async () => {
    const eventId = await enqueueEvent();
    const result = await dispatchWorkerFailoverNotificationBatch(env.DB, undefined, { now });
    expect(result).toEqual({
      status: "configuration_error",
      reason: "telegram_bot_token_missing"
    });
    const row = await env.DB.prepare(
      "SELECT status, attempt_count AS attemptCount FROM worker_failover_outbox WHERE id = ?"
    ).bind(eventId).first<{status:string;attemptCount:number}>();
    expect(row).toEqual({ status: "pending", attemptCount: 0 });
  });

  it("does not claim events when no active RBAC recipient exists", async () => {
    const eventId = await enqueueEvent();
    const result = await dispatchWorkerFailoverNotificationBatch(env.DB, "123456:TEST_TOKEN", { now });
    expect(result).toEqual({ status: "no_recipients" });
    const row = await env.DB.prepare(
      "SELECT status, attempt_count AS attemptCount FROM worker_failover_outbox WHERE id = ?"
    ).bind(eventId).first<{status:string;attemptCount:number}>();
    expect(row).toEqual({ status: "pending", attemptCount: 0 });
  });

  it("sends the event only to RBAC-authorized Telegram chats and acknowledges it", async () => {
    await seedRecipient();
    const eventId = await enqueueEvent();
    const requests: Array<{url:string;body:Record<string, unknown>}> = [];
    const fetcher: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    };

    const result = await dispatchWorkerFailoverNotificationBatch(
      env.DB,
      "123456:TEST_TOKEN",
      { now, fetcher, maxEvents: 1 }
    );

    expect(result.status).toBe("processed");
    if (result.status !== "processed") throw new Error("unexpected_dispatch_result");
    expect(result.results).toMatchObject([{ status: "delivered", eventId, attemptCount: 1 }]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://api.telegram.org/bot123456:TEST_TOKEN/sendMessage");
    expect(requests[0].body.chat_id).toBe("987654321");
    expect(String(requests[0].body.text)).toContain("VIRAN");
    const row = await env.DB.prepare(
      "SELECT status, attempt_count AS attemptCount FROM worker_failover_outbox WHERE id = ?"
    ).bind(eventId).first<{status:string;attemptCount:number}>();
    expect(row).toEqual({ status: "delivered", attemptCount: 1 });
  });
});
