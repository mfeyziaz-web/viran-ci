-- Bind each recoverable customer credential to the exact Worker Assignment
-- whose endpoint was embedded in the issued config. Legacy rows remain NULL
-- and are deliberately excluded from active credential resolution.

ALTER TABLE subscription_credentials ADD COLUMN assignment_id TEXT;
ALTER TABLE subscription_credentials ADD COLUMN worker_id TEXT;

CREATE INDEX idx_subscription_credentials_assignment
    ON subscription_credentials(assignment_id, worker_id, status);

CREATE TRIGGER trg_subscription_credential_issue_guard
BEFORE INSERT ON subscription_credentials
WHEN NEW.status != 'active'
  OR NEW.credential_ciphertext IS NULL
  OR NEW.credential_key_version IS NULL
  OR NEW.credential_hash IS NOT NULL
  OR NEW.assignment_id IS NULL
  OR NEW.worker_id IS NULL
  OR NOT EXISTS (
    SELECT 1
      FROM worker_assignments a
      JOIN workers w
        ON w.id = a.worker_id AND w.account_id = a.account_id
      JOIN cloudflare_accounts ca ON ca.id = w.account_id
     WHERE a.id = NEW.assignment_id
       AND a.subscription_id = NEW.subscription_id
       AND a.worker_id = NEW.worker_id
       AND a.status = 'active'
       AND w.status = 'active'
       AND ca.status = 'active'
  )
BEGIN
    SELECT RAISE(ABORT, 'subscription_credential_requires_active_assignment');
END;

CREATE TRIGGER trg_subscription_credential_assignment_immutable
BEFORE UPDATE OF assignment_id, worker_id ON subscription_credentials
WHEN OLD.assignment_id IS NOT NEW.assignment_id
  OR OLD.worker_id IS NOT NEW.worker_id
BEGIN
    SELECT RAISE(ABORT, 'subscription_credential_assignment_is_immutable');
END;

CREATE TRIGGER trg_subscription_credential_lookup_insert_guard
BEFORE INSERT ON subscription_credential_lookup_hashes
WHEN NOT EXISTS (
    SELECT 1
      FROM subscription_credentials c
     WHERE c.id = NEW.credential_id
       AND c.status = 'active'
       AND c.credential_ciphertext IS NOT NULL
       AND c.credential_key_version IS NOT NULL
       AND c.assignment_id IS NOT NULL
       AND c.worker_id IS NOT NULL
)
BEGIN
    SELECT RAISE(ABORT, 'credential_lookup_requires_recoverable_active_credential');
END;
