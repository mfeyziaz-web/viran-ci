import { ensureCustomerWallet, reviewManualDeposit, submitManualDeposit } from "../services/wallet-deposits";
import { checkoutWithWallet } from "../services/wallet-checkout";
import { listActiveProducts } from "../services/product-catalog";
import { ensureTelegramCustomerIdentity } from "../services/telegram-customer-identity";
import {
  getCustomerWalletSummary,
  getFinanceDepositReceipt,
  listCustomerDepositRequests,
  listFinanceDepositQueue
} from "../services/telegram-wallet-queries";

interface TelegramUser {
  id?: unknown;
  is_bot?: unknown;
  username?: unknown;
  first_name?: unknown;
  last_name?: unknown;
}

interface TelegramFile {
  file_id?: unknown;
}

interface TelegramWalletMessage {
  from?: TelegramUser;
  chat?: { id?: unknown; type?: unknown };
  message_id?: unknown;
  text?: unknown;
  caption?: unknown;
  document?: TelegramFile;
  photo?: TelegramFile[];
}

interface TelegramWalletUpdate {
  update_id?: unknown;
  message?: TelegramWalletMessage;
}

export interface TelegramWalletCommandBindings {
  DB?: D1Database;
  TELEGRAM_BOT_TOKEN?: string;
}

const MAX_TELEGRAM_ID = Number.MAX_SAFE_INTEGER;
const MAX_TOMAN = Math.floor(Number.MAX_SAFE_INTEGER / 10);

function textValue(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function safeCatalogLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 80) || "بسته اشتراک";
}

function formatDuration(seconds: number): string {
  const units: Array<[number, string]> = [
    [86_400, "روز"], [3_600, "ساعت"], [60, "دقیقه"]
  ];
  for (const [unitSeconds, label] of units) {
    if (seconds % unitSeconds === 0) {
      return `${new Intl.NumberFormat("fa-IR").format(seconds / unitSeconds)} ${label}`;
    }
  }
  return `${new Intl.NumberFormat("fa-IR").format(seconds)} ثانیه`;
}

function formatCatalog(products: Awaited<ReturnType<typeof listActiveProducts>>): string {
  if (products.length === 0) return "در حال حاضر بسته فعالی برای فروش وجود ندارد.";
  const lines = ["بسته‌های فعال:"];
  for (const product of products) {
    lines.push(
      "",
      safeCatalogLabel(product.name),
      `کد خرید: ${safeCatalogLabel(product.code)}`,
      `حجم: ${new Intl.NumberFormat("fa-IR").format(product.displayQuotaValue)} ${product.displayQuotaUnit}`,
      `مدت: ${formatDuration(product.durationSeconds)}`,
      `قیمت: ${formatToman(product.priceIrr)}`
    );
  }
  return lines.join("\n").slice(0, 3000);
}

function formatToman(amountIrr: number): string {
  const toman = amountIrr / 10;
  return `${new Intl.NumberFormat("fa-IR", {
    minimumFractionDigits: Number.isInteger(toman) ? 0 : 1,
    maximumFractionDigits: 1
  }).format(toman)} تومان`;
}

function parseAmount(value: string | undefined): number | null {
  if (!value) return null;
  const normalized = value
    .replace(/[۰-۹]/g, digit => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
    .replace(/[٠-٩]/g, digit => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
    .replace(/[,_٬\s]/g, "");
  if (!/^\d+$/.test(normalized)) return null;
  const amount = Number(normalized);
  return Number.isSafeInteger(amount) && amount > 0 && amount <= MAX_TOMAN
    ? amount
    : null;
}

async function telegramCall(
  token: string,
  method: string,
  payload: Record<string, unknown>,
  telegramFetch: typeof fetch
): Promise<void> {
  const response = await telegramFetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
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

async function reply(
  token: string,
  chatId: number,
  message: string,
  telegramFetch: typeof fetch
): Promise<void> {
  await telegramCall(token, "sendMessage", { chat_id: chatId, text: message }, telegramFetch);
}

function fileReference(message: TelegramWalletMessage): string | null {
  const documentId = textValue(message.document?.file_id, 500);
  if (documentId) return `document:${documentId}`;
  const photos = Array.isArray(message.photo) ? message.photo : [];
  const photoId = photos.length
    ? textValue(photos[photos.length - 1]?.file_id, 500)
    : null;
  return photoId ? `photo:${photoId}` : null;
}

function isSafeTelegramId(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_TELEGRAM_ID;
}

function safeReason(value: string): string {
  return value.trim().slice(0, 500);
}

function publicErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "telegram_customer_account_unavailable") {
    return "حساب کاربری شما فعال نیست؛ برای پیگیری با پشتیبانی تماس بگیرید.";
  }
  if (code === "deposit_review_permission_denied" ||
      code === "deposit_queue_permission_denied") {
    return "این فرمان فقط برای حساب دارای نقش مالی مجاز است.";
  }
  if (code === "deposit_request_not_found") return "درخواست واریز پیدا نشد.";
  if (code === "deposit_receipt_not_found") return "برای این درخواست رسیدی ثبت نشده است.";
  if (code === "deposit_request_not_reviewable") return "این درخواست قبلاً تعیین تکلیف شده است.";
  if (code === "deposit_review_idempotency_conflict") return "درخواست تکراری با اطلاعات متفاوت شناسایی شد.";
  if (code === "checkout_insufficient_funds") return "موجودی کیف پول برای خرید این بسته کافی نیست.";
  if (code === "checkout_product_unavailable") return "این بسته دیگر فعال یا قابل فروش نیست.";
  if (code === "checkout_free_product_not_supported") return "خرید بسته رایگان فعلاً از این مسیر پشتیبانی نمی‌شود.";
  if (code === "checkout_idempotency_conflict") return "شناسه خرید قبلاً برای بسته دیگری استفاده شده است.";
  if (code === "checkout_wallet_unavailable") return "کیف پول شما فعال نیست؛ برای پیگیری با پشتیبانی تماس بگیرید.";
  if (code === "checkout_not_applied" || code === "checkout_order_not_paid" ||
      code === "checkout_existing_order_not_paid" || code === "checkout_provision_event_missing") {
    return "خرید به‌طور کامل ثبت نشد؛ موجودی را بررسی کنید و در صورت تداوم مشکل با پشتیبانی تماس بگیرید.";
  }
  return "انجام عملیات ممکن نشد. لطفاً دوباره تلاش کنید.";
}

export async function handleTelegramWalletCommand(
  update: TelegramWalletUpdate,
  bindings: TelegramWalletCommandBindings,
  telegramFetch: typeof fetch = fetch
): Promise<boolean> {
  const message = update.message;
  const sender = message?.from;
  const chat = message?.chat;
  if (!sender || !chat || sender.is_bot !== false || chat.type !== "private" ||
      !isSafeTelegramId(sender.id) || !isSafeTelegramId(chat.id) ||
      sender.id !== chat.id) {
    return false;
  }

  const rawText = typeof message.text === "string"
    ? message.text
    : typeof message.caption === "string" ? message.caption : "";
  const parts = rawText.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  const command = (parts[0] ?? "").split("@")[0]?.toLowerCase();
  const supported = new Set([
    "/start", "/help", "/wallet", "/deposit", "/mydeposits",
    "/deposits", "/approve", "/reject", "/receipt", "/buy"
  ]);
  if (!command || !supported.has(command)) return false;

  const token = bindings.TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !bindings.DB) {
    if (token) await reply(token, chat.id, "سرویس فعلاً در دسترس نیست.", telegramFetch);
    return true;
  }

  if (command === "/help") {
    await reply(token, chat.id,
      "فرمان‌ها:\n/start — شروع و ساخت حساب\n/wallet — موجودی کیف پول\n/deposit مبلغ‌به‌تومان توضیح — ثبت واریز دستی (می‌توانی رسید را همراه پیام بفرستی)\n/mydeposits — وضعیت واریزهای من\n/buy کد_بسته — خرید بسته با کیف پول\n\nفرمان‌های مالی:\n/deposits — صف درخواست‌های واریز\n/receipt شناسه — دریافت رسید\n/approve شناسه توضیح — تأیید واریز\n/reject شناسه توضیح — رد واریز",
      telegramFetch);
    return true;
  }

  const now = Date.now();
  let customer: Awaited<ReturnType<typeof ensureTelegramCustomerIdentity>>;
  try {
    customer = await ensureTelegramCustomerIdentity(bindings.DB, {
      telegramUserId: String(sender.id),
      username: textValue(sender.username, 64),
      firstName: textValue(sender.first_name, 128),
      lastName: textValue(sender.last_name, 128),
      requestedAt: now
    });
  } catch (error) {
    await reply(token, chat.id, publicErrorMessage(error), telegramFetch);
    return true;
  }

  try {
    if (command === "/start" || command === "/wallet") {
      await ensureCustomerWallet({ DB: bindings.DB }, {
        userId: customer.userId,
        requestedAt: now
      });
      const wallet = await getCustomerWalletSummary(bindings.DB, customer.userId);
      const greeting = command === "/start"
        ? "حساب VIRAN شما آماده است.\n"
        : "";
      let catalogText = "";
      if (command === "/start") {
        try {
          catalogText = "\n\n" + formatCatalog(await listActiveProducts(
            { DB: bindings.DB }, { nowMs: now, limit: 10 }
          ));
        } catch {
          catalogText = "\n\nنمایش بسته‌ها فعلاً ممکن نیست.";
        }
      }
      await reply(token, chat.id,
        `${greeting}موجودی کیف پول: ${formatToman(wallet.balanceIrr)}\nوضعیت: ${wallet.status === "active" ? "فعال" : "غیرفعال"}${catalogText}\n\nبرای راهنما /help را بفرست.`,
        telegramFetch);
      return true;
    }

    if (command === "/buy") {
      const productCode = textValue(parts[1], 80)?.toUpperCase();
      if (!productCode) {
        await reply(token, chat.id,
          "فرمت صحیح: /buy کد_خرید\nبرای دیدن کد بسته‌ها /start را بفرست.",
          telegramFetch);
        return true;
      }
      const updateId = update.update_id;
      if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) {
        await reply(token, chat.id, "شناسه پیام معتبر نیست؛ دوباره فرمان را ارسال کن.", telegramFetch);
        return true;
      }
      const catalog = await listActiveProducts({ DB: bindings.DB }, { nowMs: now, limit: 100 });
      const product = catalog.find(item => item.code.toUpperCase() === productCode);
      if (!product) {
        await reply(token, chat.id, "کد بسته پیدا نشد یا بسته دیگر فعال نیست. /start را بررسی کن.",
          telegramFetch);
        return true;
      }
      const result = await checkoutWithWallet({ DB: bindings.DB }, {
        userId: customer.userId,
        productId: product.productId,
        idempotencyKey: `telegram-update-${updateId}`,
        requestedAt: now
      });
      await reply(token, chat.id,
        `${result.status === "already_paid" ? "این خرید قبلاً ثبت شده است." : "خرید با موفقیت ثبت شد."}
شماره سفارش: ${result.orderNumber}
مبلغ: ${formatToman(result.totalIrr)}
وضعیت: پرداخت شد؛ در صف آماده‌سازی سرویس قرار گرفت.`,
        telegramFetch);
      return true;
    }

    if (command === "/deposit") {
      const amount = parseAmount(parts[1]);
      if (amount === null) {
        await reply(token, chat.id,
          "فرمت صحیح: /deposit مبلغ توضیح\nمثال: /deposit 250000 واریز بانکی (مبلغ به تومان)",
          telegramFetch);
        return true;
      }
      const updateId = update.update_id;
      if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) {
        await reply(token, chat.id, "شناسه پیام معتبر نیست؛ دوباره فرمان را ارسال کن.", telegramFetch);
        return true;
      }
      const note = textValue(parts.slice(2).join(" "), 500);
      const receiptFileId = fileReference(message);
      const result = await submitManualDeposit({ DB: bindings.DB }, {
        userId: customer.userId,
        amountIrr: amount * 10,
        idempotencyKey: `telegram-update-${updateId}`,
        requestedAt: now,
        receiptFileId,
        customerNote: note
      });
      await reply(token, chat.id,
        `درخواست واریز ثبت شد.\nشناسه: ${result.depositRequestId}\nمبلغ: ${formatToman(amount * 10)}\nوضعیت: در انتظار بررسی مالی`,
        telegramFetch);
      return true;
    }

    if (command === "/mydeposits") {
      const deposits = await listCustomerDepositRequests(bindings.DB, customer.userId, 5);
      const output = deposits.length
        ? deposits.map(item =>
            `• ${item.id}\n  ${formatToman(item.amountIrr)} — ${item.status}${item.receiptAttached ? " — رسید ثبت شده" : ""}`
          ).join("\n")
        : "هنوز درخواست واریزی ثبت نکرده‌ای.";
      await reply(token, chat.id, output, telegramFetch);
      return true;
    }

    if (command === "/deposits") {
      const queue = await listFinanceDepositQueue(bindings.DB, customer.userId, now, 10);
      const output = queue.length
        ? queue.map(item =>
            `• ${item.id}\n  ${formatToman(item.amountIrr)} — ${item.customerName ?? "مشتری"} — ${item.status}${item.receiptAttached ? " — رسید دارد" : " — بدون رسید"}${item.customerNote ? `\n  توضیح: ${item.customerNote.slice(0, 120)}` : ""}`
          ).join("\n")
        : "درخواست واریز در انتظار بررسی وجود ندارد.";
      await reply(token, chat.id, output, telegramFetch);
      return true;
    }

    if (command === "/receipt") {
      const depositRequestId = parts[1];
      if (!depositRequestId) {
        await reply(token, chat.id, "فرمت صحیح: /receipt شناسه‌درخواست", telegramFetch);
        return true;
      }
      const receipt = await getFinanceDepositReceipt(
        bindings.DB, customer.userId, depositRequestId, now
      );
      const separator = receipt.receiptFileRef.indexOf(":");
      const kind = separator > 0 ? receipt.receiptFileRef.slice(0, separator) : "document";
      const fileId = separator > 0
        ? receipt.receiptFileRef.slice(separator + 1)
        : receipt.receiptFileRef;
      const method = kind === "photo" ? "sendPhoto" : "sendDocument";
      const mediaField = kind === "photo" ? "photo" : "document";
      await telegramCall(token, method, {
        chat_id: chat.id,
        [mediaField]: fileId,
        caption: `رسید درخواست ${receipt.depositRequestId} — ${formatToman(receipt.amountIrr)}`
      }, telegramFetch);
      return true;
    }

    if (command === "/approve" || command === "/reject") {
      const depositRequestId = parts[1];
      const reason = safeReason(parts.slice(2).join(" "));
      if (!depositRequestId || reason.length < 3) {
        await reply(token, chat.id,
          `فرمت صحیح: ${command} شناسه‌درخواست توضیح`,
          telegramFetch);
        return true;
      }
      const updateId = update.update_id;
      if (typeof updateId !== "number" || !Number.isSafeInteger(updateId) || updateId < 0) {
        await reply(token, chat.id, "شناسه پیام معتبر نیست؛ دوباره فرمان را ارسال کن.", telegramFetch);
        return true;
      }
      const result = await reviewManualDeposit({ DB: bindings.DB }, {
        depositRequestId,
        actorUserId: customer.userId,
        decision: command === "/approve" ? "approve" : "reject",
        reason,
        idempotencyKey: `telegram-update-${updateId}`,
        requestedAt: now
      });
      await reply(token, chat.id,
        result.status === "already_decided"
          ? "این درخواست قبلاً با همین تصمیم بررسی شده است."
          : command === "/approve" ? "واریز تأیید شد و کیف پول مشتری شارژ شد." : "درخواست واریز رد شد.",
        telegramFetch);
      return true;
    }
  } catch (error) {
    await reply(token, chat.id, publicErrorMessage(error), telegramFetch);
    return true;
  }

  return false;
}
