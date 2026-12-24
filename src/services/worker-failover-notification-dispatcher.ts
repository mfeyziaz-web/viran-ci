import { loadWorkerFailoverAdminChatIds } from "./worker-failover-notification-recipients";
import { createTelegramFailoverNotificationDelivery } from "./telegram-failover-notifier";
import {
  dispatchNextWorkerFailoverNotification,
  type NotificationDispatchOptions,
  type NotificationDispatchResult
} from "./worker-failover-outbox";

export interface WorkerFailoverNotificationDispatcherOptions
  extends NotificationDispatchOptions {
  maxEvents?: number;
  fetcher?: typeof fetch;
}

export type WorkerFailoverNotificationBatchResult =
  | { status: "configuration_error"; reason: "telegram_bot_token_missing" }
  | { status: "no_recipients" }
  | { status: "processed"; results: NotificationDispatchResult[] };

export async function dispatchWorkerFailoverNotificationBatch(
  db: D1Database,
  botToken: string | undefined,
  options: WorkerFailoverNotificationDispatcherOptions
): Promise<WorkerFailoverNotificationBatchResult> {
  if (!botToken?.trim()) {
    return { status: "configuration_error", reason: "telegram_bot_token_missing" };
  }

  const maxEvents = options.maxEvents ?? 10;
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || maxEvents > 50) {
    throw new Error("invalid_notification_batch_size");
  }

  const recipients = await loadWorkerFailoverAdminChatIds(db, options.now);
  if (recipients.length === 0) {
    return { status: "no_recipients" };
  }

  const deliver = createTelegramFailoverNotificationDelivery({
    botToken,
    adminChatIds: recipients,
    fetcher: options.fetcher
  });

  const results: NotificationDispatchResult[] = [];
  for (let index = 0; index < maxEvents; index += 1) {
    const result = await dispatchNextWorkerFailoverNotification(db, deliver, options);
    if (result.status === "idle") break;
    results.push(result);
  }

  return { status: "processed", results };
}
