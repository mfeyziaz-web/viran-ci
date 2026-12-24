const ADMIN_ROLE_ID = "role-admin-v1";

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

export async function bootstrapInitialAdmin(
  database: D1Database,
  telegramUserId: string,
  now: number = Date.now()
): Promise<boolean> {
  if (!/^\d{1,16}$/.test(telegramUserId) || !Number.isSafeInteger(Number(telegramUserId)) || Number(telegramUserId) <= 0 || !Number.isSafeInteger(now) || now < 0) {
    return false;
  }

  const claimToken = randomHex(24);
  const userId = newId("usr");
  const identityId = newId("uid");
  const userRoleId = newId("ur");
  const auditId = newId("aud");

  // Each dependent INSERT deliberately violates a NOT NULL primary-key
  // constraint if its prerequisite is absent. D1 batch then rolls back the
  // claim and every preceding write instead of committing a partial account.
  const results = await database.batch([
    database.prepare(`
      UPDATE admin_bootstrap_state
         SET claim_token = ?, claimed_at = ?
       WHERE id = 1
         AND status = 'pending'
         AND claim_token IS NULL
         AND claimed_at IS NULL
         AND completed_at IS NULL
         AND completed_user_id IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM user_roles ur
           JOIN roles r ON r.id = ur.role_id AND r.code = 'admin'
           JOIN users u ON u.id = ur.user_id AND u.status = 'active'
           WHERE ur.revoked_at IS NULL
             AND (ur.expires_at IS NULL OR ur.expires_at > ?)
         )
    `).bind(claimToken, now, now),
    database.prepare(`
      INSERT INTO users (id, display_name, status, created_at, updated_at)
      SELECT
        CASE WHEN EXISTS (
          SELECT 1 FROM admin_bootstrap_state
          WHERE id = 1 AND status = 'pending' AND claim_token = ?
        ) THEN ? ELSE NULL END,
        'VIRAN Administrator', 'active', ?, ?
    `).bind(claimToken, userId, now, now),
    database.prepare(`
      INSERT INTO user_identities (
        id, user_id, provider, provider_user_id, is_primary, created_at, last_seen_at
      )
      SELECT
        CASE WHEN EXISTS (
          SELECT 1 FROM admin_bootstrap_state
          WHERE id = 1 AND status = 'pending' AND claim_token = ?
        ) AND EXISTS (SELECT 1 FROM users WHERE id = ?)
        THEN ? ELSE NULL END,
        ?, 'telegram', ?, 1, ?, ?
    `).bind(claimToken, userId, identityId, userId, telegramUserId, now, now),
    database.prepare(`
      INSERT INTO user_roles (
        id, user_id, role_id, assigned_by, assigned_at, expires_at, revoked_at
      )
      SELECT
        CASE WHEN EXISTS (
          SELECT 1 FROM admin_bootstrap_state
          WHERE id = 1 AND status = 'pending' AND claim_token = ?
        ) AND EXISTS (SELECT 1 FROM user_identities WHERE id = ?)
        AND EXISTS (SELECT 1 FROM roles WHERE id = ?)
        THEN ? ELSE NULL END,
        ?, ?, NULL, ?, NULL, NULL
    `).bind(claimToken, identityId, ADMIN_ROLE_ID, userRoleId, userId, ADMIN_ROLE_ID, now),
    database.prepare(`
      INSERT INTO audit_logs (
        id, actor_user_id, action, target_type, target_id, reason, metadata_json, created_at
      )
      SELECT
        CASE WHEN EXISTS (
          SELECT 1 FROM admin_bootstrap_state
          WHERE id = 1 AND status = 'pending' AND claim_token = ?
        ) AND EXISTS (
          SELECT 1 FROM user_roles
          WHERE id = ? AND user_id = ? AND role_id = ?
            AND revoked_at IS NULL AND assigned_by IS NULL
        ) THEN ? ELSE NULL END,
        NULL, 'identity.admin_bootstrap.completed', 'user', ?,
        'Initial administrator bootstrap completed by verified Telegram owner.',
        json_object('bootstrap_method', 'telegram_owner', 'identity_provider', 'telegram'),
        ?
    `).bind(claimToken, userRoleId, userId, ADMIN_ROLE_ID, auditId, userId, now),
    database.prepare(`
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
           WHERE id = ? AND user_id = ? AND role_id = ?
             AND revoked_at IS NULL AND assigned_by IS NULL
         )
         AND EXISTS (
           SELECT 1 FROM audit_logs
           WHERE id = ? AND action = 'identity.admin_bootstrap.completed'
             AND target_type = 'user' AND target_id = ?
         )
    `).bind(now, userId, claimToken, userRoleId, userId, ADMIN_ROLE_ID, auditId, userId)
  ]);

  if (results.length !== 6 || results.some((result) => result.meta.changes !== 1)) {
    throw new Error("admin_bootstrap_batch_invariant_failed");
  }

  return true;
}
