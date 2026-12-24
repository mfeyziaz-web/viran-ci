import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleTelegramWalletCommand } from "../src/telegram/wallet-commands";

const db = env.SERVICE_TEST_DB;
const telegramId = (): number => Number("7" + randomUUID().replace(/\D/g, "").slice(0, 15));

function makeUpdate(
  telegramUserId: number,
  updateId: number,
  text: string,
  media: { photo?: Array<{ file_id: string }>; document?: { file_id: string } } = {}
) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: {
        id: telegramUserId,
        is_bot: false,
        first_name: "Viran",
        last_name: "Tester"
      },
      chat: { id: telegramUserId, type: "private" },
      ...(media.photo || media.document ? { caption: text } : { text }),
      ...media
    }
  };
}

async function seedFinance(telegramUserId: number) {
  const suffix = randomUUID();
  const now = Date.now();
  const userId = "telegram-finance-" + suffix;
  await db.batch([
    db.prepare("INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES (?, 'Finance Reviewer', 'active', ?, ?)").bind(userId, now, now),
    db.prepare("INSERT INTO user_identities (id, user_id, provider, provider_user_id, is_primary, created_at, last_seen_at) VALUES (?, ?, 'telegram', ?, 1, ?, ?)").bind("telegram-finance-identity-" + suffix, userId, String(telegramUserId), now, now),
    db.prepare("INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at) VALUES (?, ?, 'role-finance-v1', ?, ?)").bind("telegram-finance-role-" + suffix, userId, userId, now)
  ]);
  return userId;
}

describe("Telegram wallet commands", () => {
  const token = "test-telegram-token";
  const bindings = { DB: db, TELEGRAM_BOT_TOKEN: token };
  const sent: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const telegramFetch: typeof fetch = async (input, init) => {
    sent.push({
      method: String(input).split("/").pop() ?? "",
      payload: JSON.parse(String(init?.body)) as Record<string, unknown>
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  it("creates the customer and wallet on /start and returns the active catalog", async () => {
    const id = telegramId();
    const suffix = randomUUID();
    const now = Date.now();
    const productId = `start-catalog-product-${suffix}`;
    const versionId = `start-catalog-version-${suffix}`;
    const productName = `VIRAN start test ${suffix.slice(0, 8)}`;
    await db.batch([
      db.prepare(`
        INSERT INTO products (id, code, name, description, status, created_at, updated_at)
        VALUES (?, ?, ?, 'Telegram start catalog test', 'active', ?, ?)
      `).bind(productId, `start-catalog-${suffix}`, productName, now, now),
      db.prepare(`
        INSERT INTO product_versions (
          id, product_id, version_number, quota_bytes, duration_seconds,
          price_irr, currency_code, display_quota_value, display_quota_unit,
          status, created_at
        ) VALUES (?, ?, 1, 1000000000, 86400, 125000, 'IRR', 1, 'GB', 'active', ?)
      `).bind(versionId, productId, now)
    ]);
    const handled = await handleTelegramWalletCommand(
      makeUpdate(id, 10001, "/start"), bindings, telegramFetch
    );
    expect(handled).toBe(true);
    expect(sent.at(-1)?.method).toBe("sendMessage");
    expect(sent.at(-1)?.payload.text).toContain("حساب VIRAN شما آماده است");
    expect(sent.at(-1)?.payload.text).toContain(productName);
    expect(sent.at(-1)?.payload.text).toContain("قیمت: ۱۲٬۵۰۰ تومان");
    expect(sent.at(-1)?.payload.text).not.toContain("تومان تومان");

    const identity = await db.prepare(
      "SELECT user_id FROM user_identities WHERE provider = 'telegram' AND provider_user_id = ?"
    ).bind(String(id)).first<{ user_id: string }>();
    const wallet = await db.prepare(
      "SELECT cached_balance_irr FROM wallets WHERE user_id = ? AND currency_code = 'IRR'"
    ).bind(identity?.user_id).first<{ cached_balance_irr: number }>();
    expect(wallet?.cached_balance_irr).toBe(0);
  });

  it("accepts Persian-digit deposits with a Telegram photo receipt", async () => {
    const id = telegramId();
    const handled = await handleTelegramWalletCommand(
      makeUpdate(id, 10002, "/deposit ۱۲۵۰۰۰ انتقال بانکی", {
        photo: [{ file_id: "small-photo" }, { file_id: "large-photo" }]
      }),
      bindings,
      telegramFetch
    );
    expect(handled).toBe(true);
    expect(sent.at(-1)?.payload.text).toContain("درخواست واریز ثبت شد");

    const row = await db.prepare(`
      SELECT d.amount_irr AS amountIrr, d.receipt_file_id AS receiptFileId,
             d.customer_note AS customerNote, d.status
        FROM deposit_requests d
        JOIN user_identities ui ON ui.user_id = d.user_id
       WHERE ui.provider = 'telegram' AND ui.provider_user_id = ?
    `).bind(String(id)).first<{
      amountIrr: number; receiptFileId: string; customerNote: string; status: string;
    }>();
    expect(row).toEqual({
      amountIrr: 1250000,
      receiptFileId: "photo:large-photo",
      customerNote: "انتقال بانکی",
      status: "submitted"
    });
  });

  it("keeps the Finance queue and approval commands restricted to Finance", async () => {
    const customerTelegramId = telegramId();
    await handleTelegramWalletCommand(
      makeUpdate(customerTelegramId, 10003, "/deposit 45000 test"),
      bindings,
      telegramFetch
    );
    const customerIdentity = await db.prepare(
      "SELECT user_id FROM user_identities WHERE provider = 'telegram' AND provider_user_id = ?"
    ).bind(String(customerTelegramId)).first<{ user_id: string }>();

    const denied = await handleTelegramWalletCommand(
      makeUpdate(customerTelegramId, 10004, "/deposits"),
      bindings,
      telegramFetch
    );
    expect(denied).toBe(true);
    expect(sent.at(-1)?.payload.text).toContain("فقط برای حساب دارای نقش مالی");

    const financeTelegramId = telegramId();
    await seedFinance(financeTelegramId);
    await handleTelegramWalletCommand(
      makeUpdate(financeTelegramId, 10005, "/deposits"),
      bindings,
      telegramFetch
    );
    expect(String(sent.at(-1)?.payload.text)).toContain("•");

    const deposit = await db.prepare(
      "SELECT id FROM deposit_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 1"
    ).bind(customerIdentity?.user_id).first<{ id: string }>();
    if (!deposit) throw new Error("test_deposit_missing");

    await handleTelegramWalletCommand(
      makeUpdate(financeTelegramId, 10006, `/approve ${deposit?.id} رسید بررسی شد`),
      bindings,
      telegramFetch
    );
    const balance = await db.prepare(
      "SELECT cached_balance_irr AS balance FROM wallets WHERE user_id = ?"
    ).bind(customerIdentity?.user_id).first<{ balance: number }>();
    expect(balance?.balance).toBe(450000);

    await db.prepare(
      "UPDATE deposit_requests SET receipt_file_id = 'photo:finance-view-photo' WHERE id = ?"
    ).bind(deposit?.id).run();
    await handleTelegramWalletCommand(
      makeUpdate(financeTelegramId, 10007, `/receipt ${deposit?.id}`),
      bindings,
      telegramFetch
    );
    expect(sent.at(-1)?.method).toBe("sendPhoto");
    expect(sent.at(-1)?.payload.photo).toBe("finance-view-photo");
  });

  it("keeps deposit submission idempotent when Telegram rejects the success reply", async () => {
    const id = telegramId();
    const update = makeUpdate(id, 11010, "/deposit 25000 retry-safety");
    const rejectedTelegramFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: false, description: "temporary failure" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });

    await expect(handleTelegramWalletCommand(
      update, bindings, rejectedTelegramFetch
    )).rejects.toThrow("telegram_api_request_failed");

    const identity = await db.prepare(
      "SELECT user_id FROM user_identities WHERE provider = 'telegram' AND provider_user_id = ?"
    ).bind(String(id)).first<{ user_id: string }>();
    const beforeRetry = await db.prepare(
      "SELECT id, amount_irr AS amountIrr FROM deposit_requests WHERE user_id = ?"
    ).bind(identity?.user_id).all<{ id: string; amountIrr: number }>();
    expect(beforeRetry.results).toHaveLength(1);
    expect(beforeRetry.results[0]?.amountIrr).toBe(250000);

    await handleTelegramWalletCommand(update, bindings, telegramFetch);
    const afterRetry = await db.prepare(
      "SELECT id FROM deposit_requests WHERE user_id = ?"
    ).bind(identity?.user_id).all<{ id: string }>();
    expect(afterRetry.results).toHaveLength(1);
  });

  it("ignores group messages and unsupported commands", async () => {
    const id = telegramId();
    const group = {
      update_id: 10008,
      message: {
        from: { id, is_bot: false },
        chat: { id: -100123, type: "supergroup" },
        text: "/wallet"
      }
    };
    expect(await handleTelegramWalletCommand(group, bindings, telegramFetch)).toBe(false);
    expect(await handleTelegramWalletCommand(
      makeUpdate(id, 10009, "/unknown"), bindings, telegramFetch
    )).toBe(false);
  });
});
