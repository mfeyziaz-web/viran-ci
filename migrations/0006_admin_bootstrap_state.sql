-- VIRAN one-time initial administrator bootstrap state
-- Version: 0006
-- Fresh, isolated Production D1 databases only. Never apply to existing user DBs.
-- The application must claim, create identity/role/audit, and complete this state
-- in one D1Database.batch(). A failed batch rolls the claim back automatically.

CREATE TABLE admin_bootstrap_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
    claim_token TEXT,
    claimed_at INTEGER,
    completed_at INTEGER,
    completed_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
    CHECK (
        (status = 'pending'
         AND completed_at IS NULL
         AND completed_user_id IS NULL)
        OR
        (status = 'completed'
         AND claim_token IS NULL
         AND claimed_at IS NULL
         AND completed_at IS NOT NULL
         AND completed_user_id IS NOT NULL)
    ),
    CHECK (
        (claim_token IS NULL AND claimed_at IS NULL)
        OR
        (status = 'pending' AND claim_token IS NOT NULL
         AND length(trim(claim_token)) BETWEEN 32 AND 128
         AND claimed_at IS NOT NULL)
    )
) STRICT;

INSERT INTO admin_bootstrap_state
    (id, status, claim_token, claimed_at, completed_at, completed_user_id)
VALUES
    (1, 'pending', NULL, NULL, NULL, NULL);

-- A claim is permitted only from the pristine pending state and only while no
-- active administrator assignment exists. Completion requires an active admin
-- assignment and the matching immutable audit event to exist.
CREATE TRIGGER trg_admin_bootstrap_state_update_guard
BEFORE UPDATE ON admin_bootstrap_state
WHEN OLD.id != NEW.id
  OR NOT (
    (
      OLD.status = 'pending'
      AND OLD.claim_token IS NULL
      AND OLD.claimed_at IS NULL
      AND OLD.completed_at IS NULL
      AND OLD.completed_user_id IS NULL
      AND NEW.status = 'pending'
      AND NEW.claim_token IS NOT NULL
      AND length(trim(NEW.claim_token)) BETWEEN 32 AND 128
      AND NEW.claimed_at IS NOT NULL
      AND NEW.completed_at IS NULL
      AND NEW.completed_user_id IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id AND r.code = 'admin'
        JOIN users u ON u.id = ur.user_id AND u.status = 'active'
        WHERE ur.revoked_at IS NULL
          AND (ur.expires_at IS NULL OR ur.expires_at > NEW.claimed_at)
      )
    )
    OR
    (
      OLD.status = 'pending'
      AND OLD.claim_token IS NOT NULL
      AND OLD.claimed_at IS NOT NULL
      AND OLD.completed_at IS NULL
      AND OLD.completed_user_id IS NULL
      AND NEW.status = 'completed'
      AND NEW.claim_token IS NULL
      AND NEW.claimed_at IS NULL
      AND NEW.completed_at IS NOT NULL
      AND NEW.completed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM users u
        JOIN user_roles ur ON ur.user_id = u.id
        JOIN roles r ON r.id = ur.role_id AND r.code = 'admin'
        WHERE u.id = NEW.completed_user_id
          AND u.status = 'active'
          AND ur.revoked_at IS NULL
          AND (ur.expires_at IS NULL OR ur.expires_at > NEW.completed_at)
          AND ur.assigned_by IS NULL
      )
      AND EXISTS (
        SELECT 1 FROM audit_logs a
        WHERE a.action = 'identity.admin_bootstrap.completed'
          AND a.target_type = 'user'
          AND a.target_id = NEW.completed_user_id
      )
    )
  )
BEGIN
    SELECT RAISE(ABORT, 'invalid_admin_bootstrap_state_transition');
END;

CREATE TRIGGER trg_admin_bootstrap_state_no_delete
BEFORE DELETE ON admin_bootstrap_state
BEGIN
    SELECT RAISE(ABORT, 'admin_bootstrap_state_is_immutable');
END;
