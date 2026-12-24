import { bootstrapInitialAdmin } from "../services/admin-bootstrap";
import { handleTelegramWalletCommand } from "./wallet-commands";

const WEBHOOK_PATH = "/telegram/webhook";
const MAX_WEBHOOK_BYTES = 16 * 1024;
const MAX_TELEGRAM_ID = Number.MAX_SAFE_INTEGER;

export interface TelegramWebhookBindings {
  DB?: D1Database;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID?: string;
}

interface TelegramMessage {
  from?: {
    id?: unknown;
    is_bot?: unknown;
  };
  chat?: {
    id?: unknown;
    type?: unknown;
  };
  text?: unknown;
  caption?: unknown;
  document?: { file_id?: unknown };
  photo?: Array<{ file_id?: unknown }>;
  message_id?: unknown;
}

interface TelegramUpdate {
  update_id?: unknown;
  message?: TelegramMessage;
}

function response(status: number, body: Record<string, boolean | string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer"
    }
  });
}

function constantTimeEqual(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function readLimitedBody(request: Request): Promise<string | null> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength && /^\d+$/.test(declaredLength) &&
      Number(declaredLength) > MAX_WEBHOOK_BYTES) {
    return null;
  }
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_WEBHOOK_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return null;
  }
}

function isBootstrapCommand(update: TelegramUpdate): {
  telegramUserId: string;
  chatId: number;
} | null {
  const message = update.message;
  const sender = message?.from;
  const chat = message?.chat;

  if (!sender || !chat || sender.is_bot !== false || chat.type !== "private") {
    return null;
  }
  if (typeof sender.id !== "number" || !Number.isSafeInteger(sender.id) ||
      sender.id <= 0 || sender.id > MAX_TELEGRAM_ID) {
    return null;
  }
  if (typeof chat.id !== "number" || !Number.isSafeInteger(chat.id) ||
      chat.id !== sender.id) {
    return null;
  }
  if (message.text !== "/bootstrap") return null;

  return { telegramUserId: String(sender.id), chatId: chat.id };
}

async function replyToTelegram(
  botToken: string,
  chatId: number,
  text: string,
  telegramFetch: typeof fetch
): Promise<void> {
  const response = await telegramFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  if (!response.ok) throw new Error("telegram_api_http_error");

  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error("telegram_api_invalid_response");
  }
  if (!result || typeof result !== "object" ||
      (result as { ok?: unknown }).ok !== true) {
    throw new Error("telegram_api_request_failed");
  }
}

export async function handleTelegramWebhook(
  request: Request,
  bindings: TelegramWebhookBindings,
  telegramFetch: typeof fetch = fetch
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== WEBHOOK_PATH) return response(404, { error: "not_found" });
  if (request.method !== "POST") return response(405, { error: "method_not_allowed" });

  const webhookSecret = bindings.TELEGRAM_WEBHOOK_SECRET;
  if (!webhookSecret || !/^[A-Za-z0-9_-]{32,256}$/.test(webhookSecret)) {
    return response(503, { error: "service_unavailable" });
  }
  const suppliedSecret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!constantTimeEqual(suppliedSecret, webhookSecret)) {
    return response(401, { error: "unauthorized" });
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
    return response(415, { error: "unsupported_media_type" });
  }

  const rawBody = await readLimitedBody(request);
  if (rawBody === null) return response(413, { error: "invalid_request" });

  let update: TelegramUpdate;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return response(400, { error: "invalid_request" });
    }
    update = parsed as TelegramUpdate;
  } catch {
    return response(400, { error: "invalid_request" });
  }

  const command = isBootstrapCommand(update);
  if (!command) {
    try {
      await handleTelegramWalletCommand(update, bindings, telegramFetch);
    } catch {
      // A non-2xx response asks Telegram to retry the same update. Deposit
      // and review operations use the update ID as their idempotency key.
      return response(503, { error: "telegram_delivery_failed" });
    }
    return response(200, { ok: true });
  }

  const botToken = bindings.TELEGRAM_BOT_TOKEN;
  const ownerTelegramId = bindings.VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID;
  if (!botToken?.trim() || !bindings.DB || !ownerTelegramId ||
      !/^\d{1,16}$/.test(ownerTelegramId) ||
      !Number.isSafeInteger(Number(ownerTelegramId)) || Number(ownerTelegramId) <= 0 ||
      String(Number(ownerTelegramId)) !== ownerTelegramId) {
    return response(503, { error: "service_unavailable" });
  }

  let created = false;
  if (command.telegramUserId === ownerTelegramId) {
    try {
      created = await bootstrapInitialAdmin(bindings.DB, command.telegramUserId);
    } catch {
      created = false;
    }
  }

  const message = created
    ? "مدیر اولیه VIRAN با موفقیت ایجاد شد. راه‌اندازی یک‌باره تکمیل شده است."
    : "درخواست راه‌اندازی انجام نشد. اگر مدیر اولیه قبلاً ایجاد شده باشد، این عملیات قابل تکرار نیست.";
  try {
    await replyToTelegram(botToken, command.chatId, message, telegramFetch);
  } catch {
    return response(503, { error: "telegram_delivery_failed" });
  }

  return response(200, { ok: true });
}
