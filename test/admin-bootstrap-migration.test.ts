import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type BootstrapTestBindings = typeof env & {
  ADMIN_BOOTSTRAP_TEST_DB: D1Database;
  PRODUCTION_MIGRATION_DB: D1Database;
};

const db = (env as BootstrapTestBindings).ADMIN_BOOTSTRAP_TEST_DB;

async function createBootstrapBatch(input: {
  claimToken: string;
  userId: string;
  identityId: string;
  telegramId: string;
  now: number;
}) {
  const { claimToken, userId, identityId, telegramId, now } = input;

  return db.batch([
    db.prepare(`
      UPDATE admin_bootstrap_state
         SET claim_token = ?, claimed_at = ?
       WHERE id = 1
         AND status = 'pending'
         AND claim_token IS NULL
         AND completed_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id AND r.code = 'admin'
           JOIN users u ON u.id = ur.user_id AND u.status = 'active'
           WHERE ur.revoked_at IS NULL
             AND (ur.expires_at IS NULL OR ur.expires_at > ?)
         )
    `).bind(claimToken, now, now),
    db.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      SELECT ?, 'Bootstrap administrator', 'active', ?, ?
      WHERE EXISTS (
        SELECT 1 FROM admin_bootstrap_state
        WHERE id = 1 AND status = 'pending' AND claim_token = ?
      )
    `).bind(userId, now, now, claimToken),
    db.prepare(`
      INSERT INTO user_identities (
        id, user_id, provider, provider_user_id, is_primary, created_at, last_seen_at
      )
      SELECT ?, ?, 'telegram', ?, 1, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM admin_bootstrap_state
        WHERE id = 1 AND status = 'pending' AND claim_token = ?
      )
    `).bind(identityId, userId, telegramId, now, now, claimToken),
    db.prepare(`
      INSERT INTO user_roles (
        id, user_id, role_id, assigned_by, assigned_at, expires_at, revoked_at
      )
      SELECT ?, ?, 'role-admin-v1', NULL, ?, NULL, NULL
      WHERE EXISTS (
        SELECT 1 FROM admin_bootstrap_state
        WHERE id = 1 AND status = 'pending' AND claim_token = ?
      )
    `).bind(`user-role-${userId}-admin`, userId, now, claimToken),
    db.prepare(`
      INSERT INTO audit_logs (
        id, actor_user_id, action, target_type, target_id, reason, metadata_json, created_at
      )
      SELECT ?, NULL, 'identity.admin_bootstrap.completed', 'user', ?,
             'Initial administrator bootstrap completed by verified Telegram owner.',
             json_object('bootstrap_method', 'telegram_owner', 'identity_provider', 'telegram'),
             ?
      WHERE EXISTS (
        SELECT 1 FROM admin_bootstrap_state
        WHERE id = 1 AND status = 'pending' AND claim_token = ?
      )
        AND EXISTS (
          SELECT 1 FROM user_roles
          WHERE user_id = ? AND role_id = 'role-admin-v1'
            AND revoked_at IS NULL AND assigned_by IS NULL
        )
    `).bind(`audit-admin-bootstrap-${userId}`, userId, now, claimToken, userId),
    db.prepare(`
      UPDATE admin_bootstrap_state
         SET status = 'completed',
             claim_token = NULL,
             claimed_at = NULL,
             completed_at = ?,
             completed_user_id = ?
       WHERE id = 1
         AND status = 'pending'
         AND claim_token = ?
         AND EXISTS (
           SELECT 1 FROM user_roles
           WHERE user_id = ? AND role_id = 'role-admin-v1'
             AND revoked_at IS NULL AND assigned_by IS NULL
         )
         AND EXISTS (
           SELECT 1 FROM audit_logs
           WHERE action = 'identity.admin_bootstrap.completed'
             AND target_type = 'user' AND target_id = ?
         )
    `).bind(now, userId, claimToken, userId, userId)
  ]);
}

describe("one-time administrator bootstrap migration", () => {
  it("creates a single pristine pending state and protects it from deletion", async () => {
    const rows = await db.prepare(
      "SELECT id, status, claim_token, completed_at, completed_user_id FROM admin_bootstrap_state"
    ).all();

    expect(rows.results).toEqual([{
      id: 1,
      status: "pending",
      claim_token: null,
      completed_at: null,
      completed_user_id: null
    }]);

    await expect(
      db.prepare("DELETE FROM admin_bootstrap_state WHERE id = 1").bind().run()
    ).rejects.toThrow("admin_bootstrap_state_is_immutable");
  });

  it("rejects completion without a valid claim and an active audited administrator", async () => {
    await expect(
      db.prepare(`
        UPDATE admin_bootstrap_state
           SET status = 'completed', completed_at = 10, completed_user_id = 'missing-user'
         WHERE id = 1
      `).bind().run()
    ).rejects.toThrow("invalid_admin_bootstrap_state_transition");

    const state = await db.prepare(
      "SELECT status, claim_token FROM admin_bootstrap_state WHERE id = 1"
    ).first<{ status: string; claim_token: string | null }>();
    expect(state).toEqual({ status: "pending", claim_token: null });
  });


  it("does not allow bootstrap when an active administrator already exists", async () => {
    const guardDb = (env as BootstrapTestBindings).PRODUCTION_MIGRATION_DB;
    await guardDb.batch([
      guardDb.prepare("INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES ('preexisting-admin-user', 'Existing admin', 'active', 1, 1)"),
      guardDb.prepare("INSERT INTO user_roles (id, user_id, role_id, assigned_by, assigned_at) VALUES ('preexisting-admin-role', 'preexisting-admin-user', 'role-admin-v1', NULL, 1)")
    ]);

    const claim = await guardDb.prepare(`
      UPDATE admin_bootstrap_state
         SET claim_token = ?, claimed_at = ?
       WHERE id = 1 AND status = 'pending' AND claim_token IS NULL
         AND completed_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id AND r.code = 'admin'
           JOIN users u ON u.id = ur.user_id AND u.status = 'active'
           WHERE ur.revoked_at IS NULL
             AND (ur.expires_at IS NULL OR ur.expires_at > ?)
         )
    `).bind("d".repeat(48), 100, 100).run();

    expect(claim.meta.changes).toBe(0);
    const state = await guardDb.prepare(
      "SELECT status, claim_token FROM admin_bootstrap_state WHERE id = 1"
    ).first<{ status: string; claim_token: string | null }>();
    expect(state).toEqual({ status: "pending", claim_token: null });
  });

  it("rolls back the claim and partial user when Telegram identity is already linked", async () => {
    await db.batch([
      db.prepare("INSERT INTO users (id, display_name, status, created_at, updated_at) VALUES ('existing-user', 'Existing', 'active', 1, 1)"),
      db.prepare("INSERT INTO user_identities (id, user_id, provider, provider_user_id, created_at) VALUES ('existing-telegram-identity', 'existing-user', 'telegram', '900001', 1)")
    ]);

    await expect(createBootstrapBatch({
      claimToken: "a".repeat(48),
      userId: "bootstrap-duplicate-user",
      identityId: "bootstrap-duplicate-identity",
      telegramId: "900001",
      now: 100
    })).rejects.toThrow();

    const state = await db.prepare(
      "SELECT status, claim_token FROM admin_bootstrap_state WHERE id = 1"
    ).first<{ status: string; claim_token: string | null }>();
    expect(state).toEqual({ status: "pending", claim_token: null });

    const partialUser = await db.prepare(
      "SELECT COUNT(*) AS count FROM users WHERE id = 'bootstrap-duplicate-user'"
    ).first<{ count: number }>();
    expect(partialUser?.count).toBe(0);
  });

  it("creates exactly one active admin atomically and refuses a second bootstrap", async () => {
    const input = {
      claimToken: "b".repeat(48),
      userId: "bootstrap-owner-user",
      identityId: "bootstrap-owner-identity",
      telegramId: "900002",
      now: 200
    };
    const results = await createBootstrapBatch(input);
    expect(results.map((result) => result.meta.changes)).toEqual([1, 1, 1, 1, 1, 1]);

    const state = await db.prepare(
      "SELECT status, claim_token, completed_at, completed_user_id FROM admin_bootstrap_state WHERE id = 1"
    ).first();
    expect(state).toEqual({
      status: "completed",
      claim_token: null,
      completed_at: 200,
      completed_user_id: "bootstrap-owner-user"
    });

    const roles = await db.prepare(`
      SELECT r.code
      FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = 'bootstrap-owner-user' AND ur.revoked_at IS NULL
      ORDER BY r.code
    `).all<{ code: string }>();
    expect(roles.results).toEqual([{ code: "admin" }]);

    const audit = await db.prepare(`
      SELECT actor_user_id, action, target_type, target_id, metadata_json
      FROM audit_logs WHERE id = 'audit-admin-bootstrap-bootstrap-owner-user'
    `).first<{
      actor_user_id: string | null;
      action: string;
      target_type: string;
      target_id: string;
      metadata_json: string | null;
    }>();
    expect(audit).toMatchObject({
      actor_user_id: null,
      action: "identity.admin_bootstrap.completed",
      target_type: "user",
      target_id: "bootstrap-owner-user"
    });
    expect(String(audit?.metadata_json)).not.toContain("900002");

    const retry = await createBootstrapBatch({
      claimToken: "c".repeat(48),
      userId: "bootstrap-second-user",
      identityId: "bootstrap-second-identity",
      telegramId: "900003",
      now: 300
    });
    expect(retry.map((result) => result.meta.changes)).toEqual([0, 0, 0, 0, 0, 0]);

    const users = await db.prepare(
      "SELECT COUNT(*) AS count FROM users WHERE id IN ('bootstrap-owner-user', 'bootstrap-second-user')"
    ).first<{ count: number }>();
    expect(users?.count).toBe(1);
  });
});
