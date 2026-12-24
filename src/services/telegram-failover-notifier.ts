import type {
  WorkerFailoverNotification,
  WorkerFailoverNotificationDelivery
} from "./worker-failover-outbox";

export interface TelegramFailoverNotifierOptions {
  botToken: string;
  adminChatIds: string[];
  fetcher?: typeof fetch;
}

function safeField(value: unknown, fallback = "نامشخص"): string {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const normalized = String(value).replace(/[\r\n\t\u0000-\u001f]/g, " ").trim();
  return normalized ? normalized.slice(0, 160) : fallback;
}

function buildMessage(notification: WorkerFailoverNotification): string {
  const payload = notification.payload;
  const subscriptionId = safeField(payload.subscription_id);
  const sourceWorkerId = safeField(payload.source_worker_id);
  const reasonCode = safeField(payload.reason_code);

  if (notification.eventType === "worker.failover.completed") {
    return [
      "VIRAN | انتقال اشتراک انجام شد",
      `اشتراک: ${subscriptionId}`,
      `Worker قبلی: ${sourceWorkerId}`,
      `Worker مقصد: ${safeField(payload.target_worker_id)}`,
      `شناسه Assignment جدید: ${safeField(payload.target_assignment_id)}`,
      `نسل: ${safeField(payload.generation)}`,
      `علت: ${reasonCode}`,
      `شناسه رویداد: ${notification.id}`
  ].join("\n");
  }

  return [
    "VIRAN | مقصد سالم و دارای ظرفیت پیدا نشد",
    `اشتراک: ${subscriptionId}`,
    `Worker مبدأ: ${sourceWorkerId}`,
    `نامزدهای بررسی‌شده: ${safeField(payload.candidate_count, "0")}`,
    `علت: ${reasonCode}`,
    `شناسه رویداد: ${notification.id}`
  ].join("\n");
}

/**
 * Telegram transport adapter. It does not read secrets or recipients from
 * process state; the caller must supply the token and authorized admin chats.
 * No Telegram request is made until the returned callback is invoked.
 */
export function createTelegramFailoverNotificationDelivery(
  options: TelegramFailoverNotifierOptions
): WorkerFailoverNotificationDelivery {
  const token = options.botToken.trim();
  const recipients = [...new Set(options.adminChatIds.map((id) => id.trim()).filter(Boolean))];
  const fetcher = options.fetcher ?? fetch;

  if (!token || token.length > 512 || /\s/.test(token)) {
    throw new Error("telegram_bot_token_invalid");
  }
  if (recipients.length === 0 || recipients.some((id) => id.length > 128)) {
    throw new Error("telegram_admin_recipients_missing_or_invalid");
  }

  return async (notification) => {
    const text = buildMessage(notification);
    for (const chatId of recipients) {
      let response: Response;
      try {
        response = await fetcher(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            disable_web_page_preview: true
          })
        });
      } catch {
        throw new Error("telegram_network_error");
      }

      if (!response.ok) {
        throw new Error(`telegram_http_${response.status}`);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new Error("telegram_response_invalid");
      }

      if (!body || typeof body !== "object" || !("ok" in body) || body.ok !== true) {
        throw new Error("telegram_api_rejected");
      }
    }
  };
}
