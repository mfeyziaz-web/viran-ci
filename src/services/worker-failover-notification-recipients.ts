const FAILOVER_NOTIFICATION_PERMISSION = "worker.failover.notify";

interface RecipientRow {
  chatId: string;
}

export async function loadWorkerFailoverAdminChatIds(
  db: D1Database,
  now: number
): Promise<string[]> {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new Error("invalid_notification_recipient_time");
  }

  const result = await db.prepare(`
    SELECT DISTINCT identity.provider_user_id AS chatId
      FROM users u
      JOIN user_identities identity
        ON identity.user_id = u.id
       AND identity.provider = 'telegram'
      JOIN user_roles user_role
        ON user_role.user_id = u.id
       AND user_role.revoked_at IS NULL
       AND (user_role.expires_at IS NULL OR user_role.expires_at > ?)
      JOIN role_permissions role_permission
        ON role_permission.role_id = user_role.role_id
      JOIN permissions permission
        ON permission.id = role_permission.permission_id
       AND permission.code = ?
     WHERE u.status = 'active'
     ORDER BY identity.provider_user_id
  `).bind(now, FAILOVER_NOTIFICATION_PERMISSION).all<RecipientRow>();

  const chatIds = (result.results ?? [])
    .map((row) => row.chatId.trim())
    .filter((chatId) => /^[0-9]{1,20}$/.test(chatId));

  return [...new Set(chatIds)];
}
