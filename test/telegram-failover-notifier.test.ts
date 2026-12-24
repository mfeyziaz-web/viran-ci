import { describe, expect, it, vi } from "vitest";
import {
  createTelegramFailoverNotificationDelivery
} from "../src/services/telegram-failover-notifier";
import type { WorkerFailoverNotification } from "../src/services/worker-failover-outbox";

const completed: WorkerFailoverNotification = {
  id: "notification-123",
  eventType: "worker.failover.completed",
  decisionId: "decision-123",
  assignmentId: "assignment-new",
  idempotencyKey: "decision-123:admin-notification:v1",
  attemptCount: 1,
  payload: {
    subscription_id: "subscription-123",
    source_worker_id: "worker-old",
    target_worker_id: "worker-new",
    target_assignment_id: "assignment-new",
    generation: 2,
    reason_code: "worker_unhealthy"
  }
};

describe("Telegram failover notification adapter", () => {
  it("sends a plain-text admin message to each unique configured chat", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });

    const deliver = createTelegramFailoverNotificationDelivery({
      botToken: "123456:secret-token",
      adminChatIds: ["10001", "10002", "10001"],
      fetcher
    });
    await deliver(completed);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe("https://api.telegram.org/bot123456:secret-token/sendMessage");
    expect(calls[0]?.body).toMatchObject({
      chat_id: "10001",
      disable_web_page_preview: true
    });
    expect(calls[0]?.body.text).toContain("انتقال اشتراک انجام شد");
    expect(calls[0]?.body.text).toContain("worker-new");
    expect(calls[0]?.body).not.toHaveProperty("parse_mode");
  });

  it("does not reveal transport response details when Telegram rejects a request", async () => {
    const fetcher = vi.fn(async () => new Response(
      JSON.stringify({ ok: false, description: "private provider detail" }),
      { status: 429, headers: { "content-type": "application/json" } }
    ));
    const deliver = createTelegramFailoverNotificationDelivery({
      botToken: "123456:secret-token",
      adminChatIds: ["10001"],
      fetcher
    });

    await expect(deliver(completed)).rejects.toThrow("telegram_http_429");
    await expect(deliver(completed)).rejects.not.toThrow("private provider detail");
  });

  it("rejects missing recipients before attempting network delivery", () => {
    expect(() => createTelegramFailoverNotificationDelivery({
      botToken: "123456:secret-token",
      adminChatIds: []
    })).toThrow("telegram_admin_recipients_missing_or_invalid");
  });

  it("does not make a network request until the delivery callback is called", () => {
    const fetcher = vi.fn();
    createTelegramFailoverNotificationDelivery({
      botToken: "123456:secret-token",
      adminChatIds: ["10001"],
      fetcher
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
