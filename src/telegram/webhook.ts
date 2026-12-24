import { bootstrapInitialAdmin } from "../services/admin-bootstrap";
import { listActiveProducts } from "../services/product-catalog";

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

function isPrivateHumanCommand(
  update: TelegramUpdate,
  expectedText: string
): { telegramUserId: string; chatId: number } | null {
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
      chat.id !== sender.id || message.text !== expectedText) {
    return null;
  }

  return { telegramUserId: String(sender.id), chatId: chat.id };
}

function isBootstrapCommand(update: TelegramUpdate) {
  return isPrivateHumanCommand(update, "/bootstrap");
}

function isStartCommand(update: TelegramUpdate) {
  return isPrivateHumanCommand(update, "/start");
}

function safeCatalogLabel(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80) || "بسته اشتراک";
}

function formatDuration(seconds: number): string {
  const units: Array<[number, string]> = [
    [86_400, "روز"],
    [3_600, "ساعت"],
    [60, "دقیقه"]
  ];
  for (const [unitSeconds, label] of units) {
    if (seconds % unitSeconds === 0) {
      return `${new Intl.NumberFormat("fa-IR").format(seconds / unitSeconds)} ${label}`;
    }
  }
  return `${new Intl.NumberFormat("fa-IR").format(seconds)} ثانیه`;
}

function formatProductCatalog(products: Awaited<ReturnType<typeof listActiveProducts>>): string {
  if (products.length === 0) {
    return "در حال حاضر بسته فعالی برای فروش وجود ندارد.";
  }

  const lines = ["بسته‌های فعال VIRAN:"];
  for (const product of products) {
    const name = safeCatalogLabel(product.name);
    const quota = `${new Intl.NumberFormat("fa-IR").format(product.displayQuotaValue)} ${product.displayQuotaUnit}`;
    const price = new Intl.NumberFormat("fa-IR").format(product.priceIrr);
    lines.push(
      "",
      name,
      `حجم: ${quota}`,
      `مدت: ${formatDuration(product.durationSeconds)}`,
      `قیمت: ${price} ریال`
    );
  }
  return lines.join("\n").slice(0, 3900);
}

async function replyToTelegram(
  botToken: string,
  chatId: number,
  text: string,
  telegramFetch: typeof fetch
): Promise<void> {
  try {
    await telegramFetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text })
    });
  } catch {
    // Never log bot tokens, Telegram IDs, or webhook payloads.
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

  const bootstrapCommand = isBootstrapCommand(update);
  const startCommand = isStartCommand(update);
  if (!bootstrapCommand && !startCommand) return response(200, { ok: true });

  const botToken = bindings.TELEGRAM_BOT_TOKEN;
  if (!botToken?.trim() || !bindings.DB) {
    return response(503, { error: "service_unavailable" });
  }

  if (startCommand) {
    try {
      const products = await listActiveProducts(
        { DB: bindings.DB },
        { nowMs: Date.now(), limit: 20 }
      );
      await replyToTelegram(
        botToken,
        startCommand.chatId,
        formatProductCatalog(products),
        telegramFetch
      );
      return response(200, { ok: true });
    } catch {
      return response(503, { error: "service_unavailable" });
    }
  }

  if (!bootstrapCommand) return response(200, { ok: true });

  const ownerTelegramId = bindings.VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID;
  if (!ownerTelegramId || !/^\d{1,16}$/.test(ownerTelegramId) ||
      !Number.isSafeInteger(Number(ownerTelegramId)) || Number(ownerTelegramId) <= 0 ||
      String(Number(ownerTelegramId)) !== ownerTelegramId) {
    return response(503, { error: "service_unavailable" });
  }

  let created = false;
  if (bootstrapCommand.telegramUserId === ownerTelegramId) {
    try {
      created = await bootstrapInitialAdmin(bindings.DB, bootstrapCommand.telegramUserId);
    } catch {
      created = false;
    }
  }

  const message = created
    ? "مدیر اولیه VIRAN با موفقیت ایجاد شد. راه‌اندازی یک‌باره تکمیل شده است."
    : "درخواست راه‌اندازی انجام نشد. اگر مدیر اولیه قبلاً ایجاد شده باشد، این عملیات قابل تکرار نیست.";
  await replyToTelegram(botToken, bootstrapCommand.chatId, message, telegramFetch);

  return response(200, { ok: true });
}
