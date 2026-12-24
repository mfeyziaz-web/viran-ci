import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleTelegramWebhook } from "../src/telegram/webhook";
import { bootstrapInitialAdmin } from "../src/services/admin-bootstrap";

type BootstrapServiceTestBindings = typeof env & {
  ADMIN_BOOTSTRAP_SERVICE_TEST_DB: D1Database;
};

const database = (env as BootstrapServiceTestBindings).ADMIN_BOOTSTRAP_SERVICE_TEST_DB;
const webhookSecret = "s".repeat(48);
const ownerTelegramId = "900000123";

function makeRequest(
  update: unknown,
  options: { secret?: string | null; contentType?: string; method?: string; path?: string } = {}
): Request {
  const headers = new Headers();
  if (options.secret !== null) {
    headers.set("x-telegram-bot-api-secret-token", options.secret ?? webhookSecret);
  }
  headers.set("content-type", options.contentType ?? "application/json");
  const method = options.method ?? "POST";
  return new Request(`https://viran.test${options.path ?? "/telegram/webhook"}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD"
      ? undefined
      : typeof update === "string" ? update : JSON.stringify(update)
  });
}

function updateFor(
  telegramId: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    update_id: 12345,
    message: {
      message_id: 1,
      from: { id: telegramId, is_bot: false, first_name: "Owner" },
      chat: { id: telegramId, type: "private" },
      text: "/bootstrap"
    },
    ...overrides
  };
}

describe("Telegram initial administrator webhook", () => {
  const sentMessages: Array<{ chat_id: number; text: string }> = [];
  const telegramFetch: typeof fetch = async (_input, init) => {
    sentMessages.push(JSON.parse(String(init?.body)) as { chat_id: number; text: string });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  const bindings = {
    DB: database,
    TELEGRAM_BOT_TOKEN: "test-bot-token-not-real",
    TELEGRAM_WEBHOOK_SECRET: webhookSecret,
    VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID: ownerTelegramId
  };

  it("rejects a missing or incorrect webhook secret without processing the update", async () => {
    const wrong = await handleTelegramWebhook(
      makeRequest(updateFor(Number(ownerTelegramId)), { secret: "x".repeat(48) }),
      bindings,
      telegramFetch
    );
    expect(wrong.status).toBe(401);

    const missing = await handleTelegramWebhook(
      makeRequest(updateFor(Number(ownerTelegramId)), { secret: null }),
      bindings,
      telegramFetch
    );
    expect(missing.status).toBe(401);
    expect(sentMessages).toHaveLength(0);
  });

  it("rejects malformed, oversized, and non-JSON webhook bodies", async () => {
    const malformed = await handleTelegramWebhook(
      makeRequest("{not-json"),
      bindings,
      telegramFetch
    );
    expect(malformed.status).toBe(400);

    const nonJson = await handleTelegramWebhook(
      makeRequest(updateFor(Number(ownerTelegramId)), { contentType: "text/plain" }),
      bindings,
      telegramFetch
    );
    expect(nonJson.status).toBe(415);

    const oversized = await handleTelegramWebhook(
      makeRequest("x".repeat(17 * 1024)),
      bindings,
      telegramFetch
    );
    expect(oversized.status).toBe(413);
  });

  it("accepts only direct private human messages with the exact bootstrap command", async () => {
    const groupUpdate = updateFor(Number(ownerTelegramId), {
      message: {
        from: { id: Number(ownerTelegramId), is_bot: false },
        chat: { id: -100123, type: "supergroup" },
        text: "/bootstrap"
      }
    });
    const group = await handleTelegramWebhook(makeRequest(groupUpdate), bindings, telegramFetch);
    expect(group.status).toBe(200);

    const botUpdate = updateFor(Number(ownerTelegramId), {
      message: {
        from: { id: Number(ownerTelegramId), is_bot: true },
        chat: { id: Number(ownerTelegramId), type: "private" },
        text: "/bootstrap"
      }
    });
    const bot = await handleTelegramWebhook(makeRequest(botUpdate), bindings, telegramFetch);
    expect(bot.status).toBe(200);

    const otherCommand = updateFor(Number(ownerTelegramId), {
      message: {
        from: { id: Number(ownerTelegramId), is_bot: false },
        chat: { id: Number(ownerTelegramId), type: "private" },
        text: "/start"
      }
    });
    const ignored = await handleTelegramWebhook(makeRequest(otherCommand), bindings, telegramFetch);
    expect(ignored.status).toBe(200);
    expect(sentMessages).toHaveLength(0);
  });

  it("does not grant bootstrap to another Telegram identity", async () => {
    const response = await handleTelegramWebhook(
      makeRequest(updateFor(900000124)),
      bindings,
      telegramFetch
    );
    expect(response.status).toBe(200);
    expect(sentMessages.at(-1)?.text).toContain("انجام نشد");

    const state = await database.prepare(
      "SELECT status, claim_token FROM admin_bootstrap_state WHERE id = 1"
    ).first<{ status: string; claim_token: string | null }>();
    expect(state).toEqual({ status: "pending", claim_token: null });

    const users = await database.prepare(
      "SELECT COUNT(*) AS count FROM users"
    ).first<{ count: number }>();
    expect(users?.count).toBe(0);
  });

  it("rolls back all bootstrap writes when the Telegram identity is already linked", async () => {
    await database.batch([
      database.prepare("INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES ('linked-user', 'Existing user', 'active', 1, 1)"),
      database.prepare("INSERT INTO user_identities (id, user_id, provider, provider_user_id, created_at) VALUES ('linked-telegram-identity', 'linked-user', 'telegram', '900000125', 1)")
    ]);

    await expect(bootstrapInitialAdmin(database, "900000125")).rejects.toThrow();

    const state = await database.prepare(
      "SELECT status, claim_token FROM admin_bootstrap_state WHERE id = 1"
    ).first<{ status: string; claim_token: string | null }>();
    expect(state).toEqual({ status: "pending", claim_token: null });

    const users = await database.prepare("SELECT COUNT(*) AS count FROM users")
      .first<{ count: number }>();
    const identities = await database.prepare("SELECT COUNT(*) AS count FROM user_identities")
      .first<{ count: number }>();
    const audits = await database.prepare("SELECT COUNT(*) AS count FROM audit_logs")
      .first<{ count: number }>();
    expect(users?.count).toBe(1);
    expect(identities?.count).toBe(1);
    expect(audits?.count).toBe(0);
  });

  it("creates exactly one administrator under concurrent requests and rejects replay", async () => {
    const requests = [0, 1].map(() =>
      handleTelegramWebhook(
        makeRequest(updateFor(Number(ownerTelegramId))),
        bindings,
        telegramFetch
      )
    );
    const responses = await Promise.all(requests);
    expect(responses.map((item) => item.status)).toEqual([200, 200]);

    const users = await database.prepare(
      "SELECT id, status FROM users WHERE display_name = 'VIRAN Administrator'"
    ).all<{ id: string; status: string }>();
    expect(users.results).toHaveLength(1);
    expect(users.results[0]?.status).toBe("active");

    const identity = await database.prepare(
      "SELECT provider, provider_user_id FROM user_identities WHERE provider_user_id = ?"
    ).bind(ownerTelegramId).first<{ provider: string; provider_user_id: string }>();
    expect(identity).toEqual({
      provider: "telegram",
      provider_user_id: ownerTelegramId
    });

    const roles = await database.prepare(`
      SELECT r.code FROM user_roles ur
      JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.revoked_at IS NULL
      ORDER BY r.code
    `).bind(users.results[0]?.id).all<{ code: string }>();
    expect(roles.results).toEqual([{ code: "admin" }]);

    const audit = await database.prepare(
      "SELECT actor_user_id, metadata_json FROM audit_logs WHERE action = 'identity.admin_bootstrap.completed' AND target_id = ?"
    ).bind(users.results[0]?.id).first<{ actor_user_id: string | null; metadata_json: string | null }>();
    expect(audit?.actor_user_id).toBeNull();
    expect(audit?.metadata_json).not.toContain(ownerTelegramId);

    const state = await database.prepare(
      "SELECT status, claim_token, completed_user_id FROM admin_bootstrap_state WHERE id = 1"
    ).first<{ status: string; claim_token: string | null; completed_user_id: string | null }>();
    expect(state).toEqual({
      status: "completed",
      claim_token: null,
      completed_user_id: users.results[0]?.id
    });

    const countBeforeReplay = users.results.length;
    const replay = await handleTelegramWebhook(
      makeRequest(updateFor(Number(ownerTelegramId))),
      bindings,
      telegramFetch
    );
    expect(replay.status).toBe(200);

    const usersAfterReplay = await database.prepare(
      "SELECT COUNT(*) AS count FROM users WHERE display_name = 'VIRAN Administrator'"
    ).first<{ count: number }>();
    expect(usersAfterReplay?.count).toBe(countBeforeReplay);
    expect(sentMessages.filter((message) => message.text.includes("با موفقیت ایجاد شد"))).toHaveLength(1);
  });

  it("shows the active product catalog for a private /start command without creating an account", async () => {
    const suffix = randomUUID();
    const now = Date.now();
    const telegramId = 900001000 + Math.floor(Math.random() * 100000);
    const productId = `telegram-catalog-product-${suffix}`;
    const versionId = `telegram-catalog-version-${suffix}`;
    const productName = `VIRAN starter ${suffix.slice(0, 8)}`;

    await database.batch([
      database.prepare(`
        INSERT INTO products (id, code, name, description, status, created_at, updated_at)
        VALUES (?, ?, ?, 'Catalog item for webhook test', 'active', ?, ?)
      `).bind(productId, `telegram-catalog-${suffix}`, productName, now, now),
      database.prepare(`
        INSERT INTO product_versions (
          id, product_id, version_number, quota_bytes, duration_seconds,
          price_irr, currency_code, display_quota_value, display_quota_unit,
          status, created_at
        ) VALUES (?, ?, 1, 1000000000, 86400, 125000, 'IRR', 1, 'GB', 'active', ?)
      `).bind(versionId, productId, now)
    ]);

    const identityBefore = await database.prepare(
      "SELECT COUNT(*) AS count FROM user_identities WHERE provider = 'telegram' AND provider_user_id = ?"
    ).bind(String(telegramId)).first<{ count: number }>();

    const startUpdate = updateFor(telegramId, {
      message: {
        from: { id: telegramId, is_bot: false },
        chat: { id: telegramId, type: "private" },
        text: "/start"
      }
    });
    const startResponse = await handleTelegramWebhook(
      makeRequest(startUpdate),
      bindings,
      telegramFetch
    );

    expect(startResponse.status).toBe(200);
    const sent = sentMessages.at(-1);
    expect(sent?.chat_id).toBe(telegramId);
    expect(sent?.text).toContain(productName);
    expect(sent?.text).toContain("حجم:");
    expect(sent?.text).toContain("مدت:");
    expect(sent?.text).toContain("قیمت:");
    expect(sent?.text).not.toContain(productId);

    const identityAfter = await database.prepare(
      "SELECT COUNT(*) AS count FROM user_identities WHERE provider = 'telegram' AND provider_user_id = ?"
    ).bind(String(telegramId)).first<{ count: number }>();
    expect(identityAfter?.count).toBe(identityBefore?.count ?? 0);

    const sentCount = sentMessages.length;
    const groupUpdate = updateFor(telegramId, {
      message: {
        from: { id: telegramId, is_bot: false },
        chat: { id: -100123456, type: "supergroup" },
        text: "/start"
      }
    });
    const groupResponse = await handleTelegramWebhook(
      makeRequest(groupUpdate),
      bindings,
      telegramFetch
    );
    expect(groupResponse.status).toBe(200);
    expect(sentMessages).toHaveLength(sentCount);
  });

  it("rejects unsupported method and path", async () => {
    const wrongMethod = await handleTelegramWebhook(
      makeRequest(updateFor(Number(ownerTelegramId)), { method: "GET" }),
      bindings,
      telegramFetch
    );
    expect(wrongMethod.status).toBe(405);

    const wrongPath = await handleTelegramWebhook(
      makeRequest(updateFor(Number(ownerTelegramId)), { path: "/telegram/other" }),
      bindings,
      telegramFetch
    );
    expect(wrongPath.status).toBe(404);
  });
});
