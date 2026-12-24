export interface TelegramCustomerIdentityInput {
  telegramUserId: string;
  displayName?: string | null;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  requestedAt: number;
}

export interface TelegramCustomerIdentity {
  userId: string;
  displayName: string | null;
  status: "active";
  telegramUserId: string;
}

const CUSTOMER_ROLE_ID = "role-customer-v1";

function normalizeOptionalText(value: string | null | undefined, maxLength: number): string | null {
  if (value == null || typeof value !== "string") return null;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function validateInput(input: TelegramCustomerIdentityInput): void {
  if (!/^\d{1,16}$/.test(input.telegramUserId) ||
      !Number.isSafeInteger(Number(input.telegramUserId)) ||
      Number(input.telegramUserId) <= 0 ||
      String(Number(input.telegramUserId)) !== input.telegramUserId) {
    throw new Error("invalid_telegram_customer_identity");
  }
  if (!Number.isSafeInteger(input.requestedAt) || input.requestedAt <= 0) {
    throw new Error("invalid_telegram_customer_timestamp");
  }
}

async function stableId(prefix: string, value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const hex = Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `${prefix}-${hex.slice(0, 40)}`;
}

/**
 * Resolves a Telegram identity to one active VIRAN customer.
 * New users, their Telegram identity, and the customer role are created
 * idempotently. Existing identities are never relinked or reactivated.
 */
export async function ensureTelegramCustomerIdentity(
  db: D1Database,
  input: TelegramCustomerIdentityInput
): Promise<TelegramCustomerIdentity> {
  validateInput(input);

  const username = normalizeOptionalText(input.username, 64);
  const firstName = normalizeOptionalText(input.firstName, 128);
  const lastName = normalizeOptionalText(input.lastName, 128);
  const requestedName = normalizeOptionalText(input.displayName, 120);
  const displayName = requestedName ??
    ([firstName, lastName].filter(Boolean).join(" ").slice(0, 120) || "Telegram customer");

  const userId = await stableId("usr-telegram", input.telegramUserId);
  const identityId = await stableId("uid-telegram", input.telegramUserId);
  const roleAssignmentId = await stableId("ur-customer-telegram", input.telegramUserId);

  await db.batch([
    db.prepare(`
      INSERT OR IGNORE INTO users (id, display_name, status, created_at, updated_at)
      SELECT ?, ?, 'active', ?, ?
       WHERE EXISTS (SELECT 1 FROM roles WHERE id = ? AND code = 'customer')
         AND NOT EXISTS (
           SELECT 1 FROM user_identities
            WHERE provider = 'telegram' AND provider_user_id = ?
         )
    `).bind(userId, displayName, input.requestedAt, input.requestedAt,
      CUSTOMER_ROLE_ID, input.telegramUserId),
    db.prepare(`
      INSERT OR IGNORE INTO user_identities (
        id, user_id, provider, provider_user_id, username, first_name,
        last_name, is_primary, created_at, last_seen_at
      )
      SELECT ?, ?, 'telegram', ?, ?, ?, ?, 1, ?, ?
       WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')
         AND NOT EXISTS (
           SELECT 1 FROM user_identities
            WHERE provider = 'telegram' AND provider_user_id = ?
         )
    `).bind(identityId, userId, input.telegramUserId, username, firstName,
      lastName, input.requestedAt, input.requestedAt, userId, input.telegramUserId),
    db.prepare(`
      INSERT OR IGNORE INTO user_roles (
        id, user_id, role_id, assigned_by, assigned_at, expires_at, revoked_at
      )
      SELECT ?, ui.user_id, ?, NULL, ?, NULL, NULL
        FROM user_identities ui
        JOIN users u ON u.id = ui.user_id AND u.status = 'active'
       WHERE ui.provider = 'telegram' AND ui.provider_user_id = ?
         AND EXISTS (SELECT 1 FROM roles WHERE id = ? AND code = 'customer')
    `).bind(roleAssignmentId, CUSTOMER_ROLE_ID, input.requestedAt,
      input.telegramUserId, CUSTOMER_ROLE_ID),
    db.prepare(`
      UPDATE user_identities
         SET username = COALESCE(?, username), first_name = COALESCE(?, first_name),
             last_name = COALESCE(?, last_name), last_seen_at = ?
       WHERE provider = 'telegram' AND provider_user_id = ?
         AND EXISTS (
           SELECT 1 FROM users u
            WHERE u.id = user_identities.user_id AND u.status = 'active'
         )
    `).bind(username, firstName, lastName, input.requestedAt, input.telegramUserId)
  ]);

  const resolved = await db.prepare(`
    SELECT u.id AS userId, u.display_name AS displayName
      FROM user_identities ui
      JOIN users u ON u.id = ui.user_id
      JOIN user_roles ur ON ur.user_id = u.id
      JOIN roles r ON r.id = ur.role_id AND r.id = ?
     WHERE ui.provider = 'telegram' AND ui.provider_user_id = ?
       AND u.status = 'active'
       AND ur.assigned_at <= ?
       AND ur.revoked_at IS NULL
       AND (ur.expires_at IS NULL OR ur.expires_at > ?)
     LIMIT 1
  `).bind(CUSTOMER_ROLE_ID, input.telegramUserId, input.requestedAt, input.requestedAt).first<{
    userId: string;
    displayName: string | null;
  }>();

  if (resolved) {
    return {
      userId: resolved.userId,
      displayName: resolved.displayName,
      status: "active",
      telegramUserId: input.telegramUserId
    };
  }

  const linked = await db.prepare(`
    SELECT u.status AS status
      FROM user_identities ui
      JOIN users u ON u.id = ui.user_id
     WHERE ui.provider = 'telegram' AND ui.provider_user_id = ?
  `).bind(input.telegramUserId).first<{ status: string }>();

  if (linked?.status === "suspended" || linked?.status === "closed") {
    throw new Error("telegram_customer_account_unavailable");
  }
  throw new Error("telegram_customer_role_unavailable");
}
