-- Idempotent, assignment-aware credential issuance.
-- Existing credentials remain legacy rows with NULL issuance metadata.

ALTER TABLE subscription_credentials ADD COLUMN issuance_idempotency_key TEXT;
ALTER TABLE subscription_credentials ADD COLUMN issuance_request_fingerprint TEXT;
ALTER TABLE subscription_credentials ADD COLUMN issuance_fingerprint_key_version INTEGER;
ALTER TABLE subscription_credentials ADD COLUMN rotated_from_credential_id TEXT
    REFERENCES subscription_credentials(id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX uq_subscription_credential_issuance_idempotency
    ON subscription_credentials(issuance_idempotency_key)
    WHERE issuance_idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX uq_subscription_credential_version
    ON subscription_credentials(subscription_id, credential_version);

DROP TRIGGER IF EXISTS trg_subscription_credential_issue_guard;
CREATE TRIGGER trg_subscription_credential_issue_guard
BEFORE INSERT ON subscription_credentials
WHEN NEW.status != 'active'
  OR NEW.credential_ciphertext IS NULL
  OR NEW.credential_key_version IS NULL
  OR NEW.credential_hash IS NOT NULL
  OR NEW.assignment_id IS NULL
  OR NEW.worker_id IS NULL
  OR (
    NEW.credential_type = 'vless'
    AND (
      NEW.issuance_idempotency_key IS NULL
      OR length(NEW.issuance_idempotency_key) < 8
      OR length(NEW.issuance_idempotency_key) > 128
      OR NEW.issuance_request_fingerprint IS NULL
      OR length(NEW.issuance_request_fingerprint) != 64
      OR NEW.issuance_request_fingerprint GLOB '*[^0-9a-f]*'
      OR NEW.issuance_fingerprint_key_version IS NULL
      OR NEW.issuance_fingerprint_key_version <= 0
    )
  )
  OR NOT EXISTS (
    SELECT 1
      FROM subscriptions s
      JOIN users u ON u.id = s.customer_user_id
      JOIN worker_assignments a
        ON a.id = NEW.assignment_id
       AND a.subscription_id = s.id
       AND a.worker_id = NEW.worker_id
      JOIN workers w
        ON w.id = NEW.worker_id
       AND w.id = a.worker_id
       AND w.account_id = a.account_id
      JOIN cloudflare_accounts ca ON ca.id = w.account_id
     WHERE s.id = NEW.subscription_id
       AND s.status = 'active'
       AND (s.starts_at IS NULL OR s.starts_at <= NEW.created_at)
       AND (s.expires_at IS NULL OR s.expires_at > NEW.created_at)
       AND u.status = 'active'
       AND a.status = 'active'
       AND w.status = 'active'
       AND ca.status = 'active'
       AND (
         NEW.credential_type != 'vless'
         OR (w.service_url IS NOT NULL AND length(w.service_url) > 0)
       )
  )
  OR (
    NEW.rotated_from_credential_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
        FROM subscription_credentials previous
       WHERE previous.id = NEW.rotated_from_credential_id
         AND previous.subscription_id = NEW.subscription_id
         AND previous.status = 'rotated'
         AND previous.assignment_id IS NOT NEW.assignment_id
    )
  )
BEGIN
    SELECT RAISE(ABORT, 'subscription_credential_issue_preconditions_failed');
END;

CREATE TRIGGER trg_subscription_credential_issuance_identity_immutable
BEFORE UPDATE OF
    issuance_idempotency_key,
    issuance_request_fingerprint,
    issuance_fingerprint_key_version,
    rotated_from_credential_id
ON subscription_credentials
WHEN OLD.issuance_idempotency_key IS NOT NEW.issuance_idempotency_key
  OR OLD.issuance_request_fingerprint IS NOT NEW.issuance_request_fingerprint
  OR OLD.issuance_fingerprint_key_version IS NOT NEW.issuance_fingerprint_key_version
  OR OLD.rotated_from_credential_id IS NOT NEW.rotated_from_credential_id
BEGIN
    SELECT RAISE(ABORT, 'subscription_credential_issuance_identity_is_immutable');
END;

DROP TRIGGER IF EXISTS trg_subscription_credential_lookup_insert_guard;
CREATE TRIGGER trg_subscription_credential_lookup_insert_guard
BEFORE INSERT ON subscription_credential_lookup_hashes
WHEN NOT EXISTS (
    SELECT 1
      FROM subscription_credentials c
      JOIN subscriptions s ON s.id = c.subscription_id
      JOIN worker_assignments a
        ON a.id = c.assignment_id
       AND a.subscription_id = c.subscription_id
       AND a.worker_id = c.worker_id
      JOIN workers w ON w.id = c.worker_id AND w.account_id = a.account_id
      JOIN cloudflare_accounts ca ON ca.id = w.account_id
     WHERE c.id = NEW.credential_id
       AND c.status = 'active'
       AND c.credential_ciphertext IS NOT NULL
       AND c.credential_key_version IS NOT NULL
       AND c.assignment_id IS NOT NULL
       AND c.worker_id IS NOT NULL
       AND s.status = 'active'
       AND a.status = 'active'
       AND w.status = 'active'
       AND ca.status = 'active'
)
BEGIN
    SELECT RAISE(ABORT, 'credential_lookup_requires_active_issued_credential');
END;
