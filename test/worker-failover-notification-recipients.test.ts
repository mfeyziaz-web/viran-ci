import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { loadWorkerFailoverAdminChatIds } from "../src/services/worker-failover-notification-recipients";

async function insertUser(input: {
  id: string;
  chatId: string;
  status?: string;
  roleId?: string;
  roleCode?: string;
  expiresAt?: number | null;
  revokedAt?: number | null;
  permission?: boolean;
  now: number;
}) {
  const roleId = input.roleId ?? `role-${input.id}`;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(input.id, input.id, input.status ?? "active", input.now, input.now),
    env.DB.prepare(`
      INSERT INTO user_identities (
        id, user_id, provider, provider_user_id, created_at
      ) VALUES (?, ?, 'telegram', ?, ?)
    `).bind(`identity-${input.id}`, input.id, input.chatId, input.now),
    env.DB.prepare(
      "INSERT INTO roles (id, code, name, created_at) VALUES (?, ?, ?, ?)"
    ).bind(roleId, input.roleCode ?? `role_${input.id}`, "Test role", input.now),
    env.DB.prepare(
      "INSERT INTO user_roles (id, user_id, role_id, assigned_at, expires_at, revoked_at, revoked_by) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).bind(
      `user-role-${input.id}`, input.id, roleId, input.now,
      input.expiresAt ?? null, input.revokedAt ?? null,
      input.revokedAt === null || input.revokedAt === undefined ? null : input.id
    ),
    ...(input.permission === false ? [] : [env.DB.prepare(`
      INSERT INTO role_permissions (role_id, permission_id, created_at)
      VALUES (?, 'perm_worker_failover_notify_v1', ?)
    `).bind(roleId, input.now)])
  ]);
}

describe("Failover notification RBAC recipients", () => {
  const now = 1_800_000_000_000;

  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM user_roles").run();
    await env.DB.prepare("DELETE FROM role_permissions").run();
    await env.DB.prepare("DELETE FROM user_identities").run();
    await env.DB.prepare("DELETE FROM roles").run();
    await env.DB.prepare("DELETE FROM users").run();
  });

  it("returns only active Telegram users with an active role granting the notification permission", async () => {
    await insertUser({ id: "eligible", chatId: "10001", now });
    await insertUser({ id: "no-permission", chatId: "10002", now, permission: false });
    await insertUser({ id: "suspended", chatId: "10003", now, status: "suspended" });
    await insertUser({ id: "revoked-role", chatId: "10004", now, revokedAt: now - 1 });
    await insertUser({ id: "expired-role", chatId: "10005", now, expiresAt: now - 1 });

    await expect(loadWorkerFailoverAdminChatIds(env.DB, now)).resolves.toEqual(["10001"]);
  });

  it("does not include a role that expires exactly at the evaluation time", async () => {
    await insertUser({ id: "expires-now", chatId: "10006", now, expiresAt: now });
    await expect(loadWorkerFailoverAdminChatIds(env.DB, now)).resolves.toEqual([]);
  });

  it("rejects invalid evaluation timestamps", async () => {
    await expect(loadWorkerFailoverAdminChatIds(env.DB, -1))
      .rejects.toThrow("invalid_notification_recipient_time");
  });
});
