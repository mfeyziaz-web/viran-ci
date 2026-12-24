import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ensureTelegramCustomerIdentity } from "../src/services/telegram-customer-identity";

const db = env.SERVICE_TEST_DB;
const telegramId = (): string => "7" + randomUUID().replace(/\D/g, "").slice(0, 15);

describe("Telegram customer identity service", () => {
  it("creates one active customer identity and role under concurrent requests", async () => {
    const telegramUserId = telegramId();
    const input = {
      telegramUserId,
      firstName: "Test",
      lastName: "Customer",
      username: "test_customer",
      requestedAt: Date.now()
    };

    const [first, second] = await Promise.all([
      ensureTelegramCustomerIdentity(db, input),
      ensureTelegramCustomerIdentity(db, input)
    ]);

    expect(first.userId).toBe(second.userId);
    expect(first.displayName).toBe("Test Customer");

    const counts = await db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM users WHERE id = ?) AS users,
        (SELECT COUNT(*) FROM user_identities
          WHERE provider = 'telegram' AND provider_user_id = ?) AS identities,
        (SELECT COUNT(*) FROM user_roles
          WHERE user_id = ? AND role_id = 'role-customer-v1'
            AND revoked_at IS NULL) AS customerRoles
    `).bind(first.userId, telegramUserId, first.userId).first<{
      users: number; identities: number; customerRoles: number;
    }>();

    expect(counts).toEqual({ users: 1, identities: 1, customerRoles: 1 });
  });

  it("updates Telegram profile metadata without changing the linked VIRAN user", async () => {
    const telegramUserId = telegramId();
    const first = await ensureTelegramCustomerIdentity(db, {
      telegramUserId, firstName: "First", requestedAt: Date.now()
    });
    const second = await ensureTelegramCustomerIdentity(db, {
      telegramUserId, firstName: "Updated", lastName: "Name",
      username: "updated_name", requestedAt: Date.now() + 1
    });

    expect(second.userId).toBe(first.userId);
    expect(second.displayName).toBe("First");

    const identity = await db.prepare(`
      SELECT username, first_name AS firstName, last_name AS lastName
        FROM user_identities
       WHERE provider = 'telegram' AND provider_user_id = ?
    `).bind(telegramUserId).first<{
      username: string; firstName: string; lastName: string;
    }>();
    expect(identity).toEqual({
      username: "updated_name", firstName: "Updated", lastName: "Name"
    });
  });

  it("does not reactivate or relink a suspended Telegram account", async () => {
    const telegramUserId = telegramId();
    const linked = await ensureTelegramCustomerIdentity(db, {
      telegramUserId, firstName: "Suspended", requestedAt: Date.now()
    });
    await db.prepare(
      "UPDATE users SET status = 'suspended' WHERE id = ?"
    ).bind(linked.userId).run();

    await expect(ensureTelegramCustomerIdentity(db, {
      telegramUserId, firstName: "Suspended", requestedAt: Date.now() + 1
    })).rejects.toThrow("telegram_customer_account_unavailable");

    const count = await db.prepare(
      "SELECT COUNT(*) AS count FROM user_identities WHERE provider = 'telegram' AND provider_user_id = ?"
    ).bind(telegramUserId).first<{ count: number }>();
    expect(count?.count).toBe(1);
  });

  it("does not resolve a customer role before its assigned_at time", async () => {
    const telegramUserId = telegramId();
    const linked = await ensureTelegramCustomerIdentity(db, {
      telegramUserId, firstName: "Future role", requestedAt: Date.now()
    });
    const futureStart = Date.now() + 60_000;
    await db.prepare(`
      UPDATE user_roles
         SET assigned_at = ?
       WHERE user_id = ? AND role_id = 'role-customer-v1'
    `).bind(futureStart, linked.userId).run();

    await expect(ensureTelegramCustomerIdentity(db, {
      telegramUserId, firstName: "Future role", requestedAt: futureStart - 1
    })).rejects.toThrow("telegram_customer_role_unavailable");
  });

  it("rejects malformed Telegram identities and timestamps", async () => {
    await expect(ensureTelegramCustomerIdentity(db, {
      telegramUserId: "000123", requestedAt: Date.now()
    })).rejects.toThrow("invalid_telegram_customer_identity");
    await expect(ensureTelegramCustomerIdentity(db, {
      telegramUserId: "not-a-number", requestedAt: Date.now()
    })).rejects.toThrow("invalid_telegram_customer_identity");
    await expect(ensureTelegramCustomerIdentity(db, {
      telegramUserId: telegramId(), requestedAt: 0
    })).rejects.toThrow("invalid_telegram_customer_timestamp");
  });
});
