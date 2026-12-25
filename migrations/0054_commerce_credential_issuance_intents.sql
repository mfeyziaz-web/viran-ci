-- VIRAN additive migration 0054: encrypted commerce credential issuance intents.
-- Stores only ciphertext for replay; it does not provision resources or activate jobs.

CREATE TABLE commerce_credential_issuance_intents (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL UNIQUE
      REFERENCES commerce_provisioning_jobs(id) ON DELETE RESTRICT,
    subscription_id TEXT NOT NULL
      REFERENCES subscriptions(id) ON DELETE RESTRICT,
    assignment_id TEXT NOT NULL
      REFERENCES worker_assignments(id) ON DELETE RESTRICT,
    worker_id TEXT NOT NULL
      REFERENCES workers(id) ON DELETE RESTRICT,
    endpoint_revision TEXT NOT NULL
      CHECK (length(endpoint_revision) BETWEEN 1 AND 128),
    payload_ciphertext TEXT NOT NULL
      CHECK (length(payload_ciphertext) BETWEEN 1 AND 32768),
    key_version INTEGER NOT NULL CHECK (key_version > 0),
    status TEXT NOT NULL DEFAULT 'prepared'
      CHECK (status IN ('prepared', 'issued')),
    credential_id TEXT
      REFERENCES subscription_credentials(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    issued_at INTEGER,
    CHECK (
      (status = 'prepared' AND credential_id IS NULL AND issued_at IS NULL)
      OR
      (status = 'issued' AND credential_id IS NOT NULL AND issued_at IS NOT NULL)
    ),
    CHECK (updated_at >= created_at),
    CHECK (issued_at IS NULL OR issued_at >= created_at)
) STRICT;

CREATE INDEX idx_commerce_credential_intents_status
    ON commerce_credential_issuance_intents(status, updated_at);

CREATE TRIGGER trg_commerce_credential_intent_insert_identity_guard
BEFORE INSERT ON commerce_credential_issuance_intents
WHEN NOT EXISTS (
    SELECT 1
      FROM commerce_provisioning_jobs j
      JOIN worker_assignments a
        ON a.id = NEW.assignment_id
       AND a.subscription_id = NEW.subscription_id
       AND a.worker_id = NEW.worker_id
       AND a.status = 'active'
     WHERE j.id = NEW.job_id
       AND j.subscription_id = NEW.subscription_id
)
BEGIN
  SELECT RAISE(ABORT, 'commerce_credential_intent_identity_mismatch');
END;

CREATE TRIGGER trg_commerce_credential_intent_issue_guard
BEFORE UPDATE OF status, credential_id, issued_at
ON commerce_credential_issuance_intents
WHEN NEW.status = 'issued'
 AND (
   OLD.status != 'prepared'
   OR NEW.credential_id IS NULL
   OR NEW.issued_at IS NULL
   OR NOT EXISTS (
     SELECT 1
       FROM subscription_credentials c
      WHERE c.id = NEW.credential_id
        AND c.subscription_id = NEW.subscription_id
        AND c.assignment_id = NEW.assignment_id
        AND c.worker_id = NEW.worker_id
        AND c.status = 'active'
   )
 )
BEGIN
  SELECT RAISE(ABORT, 'commerce_credential_intent_issue_requires_matching_active_credential');
END;

CREATE TRIGGER trg_commerce_credential_intent_transition_guard
BEFORE UPDATE OF status ON commerce_credential_issuance_intents
WHEN OLD.status != NEW.status
 AND NOT (OLD.status = 'prepared' AND NEW.status = 'issued')
BEGIN
  SELECT RAISE(ABORT, 'invalid_commerce_credential_intent_transition');
END;

CREATE TRIGGER trg_commerce_credential_intent_identity_immutable
BEFORE UPDATE ON commerce_credential_issuance_intents
WHEN NEW.id != OLD.id
 OR NEW.job_id != OLD.job_id
 OR NEW.subscription_id != OLD.subscription_id
 OR NEW.assignment_id != OLD.assignment_id
 OR NEW.worker_id != OLD.worker_id
 OR NEW.endpoint_revision != OLD.endpoint_revision
 OR NEW.payload_ciphertext != OLD.payload_ciphertext
 OR NEW.key_version != OLD.key_version
 OR NEW.created_at != OLD.created_at
 OR (OLD.status = 'issued' AND (
      NEW.status != OLD.status
      OR NEW.credential_id IS NOT OLD.credential_id
      OR NEW.issued_at IS NOT OLD.issued_at
 ))
BEGIN
  SELECT RAISE(ABORT, 'commerce_credential_intent_identity_is_immutable');
END;

CREATE TRIGGER trg_commerce_credential_intent_no_delete
BEFORE DELETE ON commerce_credential_issuance_intents
BEGIN
  SELECT RAISE(ABORT, 'commerce_credential_intent_history_is_immutable');
END;
