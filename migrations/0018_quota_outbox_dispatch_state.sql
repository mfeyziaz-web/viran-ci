-- Durable per-ledger dispatch claims and dispositions for every DO Outbox event.
-- The logical ledger_id is the deterministic registry ledger_key, not the
-- numeric event_id and not a transient Worker execution identifier.

CREATE TABLE quota_ledger_dispatch_claims (
  ledger_id TEXT PRIMARY KEY
    REFERENCES quota_ledger_registry(ledger_key) ON DELETE RESTRICT,
  claim_token TEXT UNIQUE,
  claimed_until INTEGER NOT NULL DEFAULT 0
    CHECK (claimed_until >= 0 AND claimed_until <= 9007199254740991),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  CHECK (
    (claim_token IS NULL AND claimed_until = 0) OR
    (claim_token IS NOT NULL AND length(claim_token) BETWEEN 16 AND 128
      AND claimed_until > 0)
  )
) STRICT;

CREATE TRIGGER trg_quota_dispatch_claim_identity_immutable
BEFORE UPDATE ON quota_ledger_dispatch_claims
WHEN NEW.ledger_id IS NOT OLD.ledger_id
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'quota_dispatch_claim_identity_is_immutable');
END;

CREATE TRIGGER trg_quota_dispatch_claim_owner_guard
BEFORE UPDATE OF claim_token, claimed_until ON quota_ledger_dispatch_claims
WHEN OLD.claim_token IS NOT NEW.claim_token
  AND NEW.claim_token IS NOT NULL
  AND OLD.claim_token IS NOT NULL
  AND OLD.claimed_until > NEW.updated_at
BEGIN
  SELECT RAISE(ABORT, 'quota_dispatch_claim_is_still_held');
END;

CREATE TRIGGER trg_quota_dispatch_claim_timestamp_monotonic
BEFORE UPDATE ON quota_ledger_dispatch_claims
WHEN NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'quota_dispatch_claim_timestamp_regression');
END;

CREATE TRIGGER trg_quota_dispatch_claim_no_delete
BEFORE DELETE ON quota_ledger_dispatch_claims
BEGIN
  SELECT RAISE(ABORT, 'quota_dispatch_claim_is_retained');
END;

CREATE TABLE quota_event_dispositions (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL
    REFERENCES quota_ledger_registry(ledger_key) ON DELETE RESTRICT,
  event_id INTEGER NOT NULL CHECK (event_id > 0),
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 128),
  schema_version INTEGER NOT NULL CHECK (schema_version BETWEEN 0 AND 2),
  subscription_id TEXT NOT NULL
    REFERENCES subscriptions(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE CHECK (
    length(idempotency_key) BETWEEN 1 AND 256 AND
    idempotency_key = 'quota-ledger:' || ledger_id || ':event:' || event_id
  ),
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  disposition TEXT NOT NULL DEFAULT 'received'
    CHECK (disposition IN ('received','applied','audit_only','quarantined')),
  inbox_id TEXT UNIQUE REFERENCES quota_event_inbox(id) ON DELETE RESTRICT,
  received_at INTEGER NOT NULL CHECK (received_at >= 0),
  processed_at INTEGER,
  rejection_code TEXT CHECK (
    rejection_code IS NULL OR length(rejection_code) BETWEEN 1 AND 96
  ),
  UNIQUE (ledger_id, event_id),
  CHECK (processed_at IS NULL OR processed_at >= received_at),
  CHECK (
    (disposition = 'received' AND processed_at IS NULL
      AND rejection_code IS NULL AND inbox_id IS NULL) OR
    (disposition = 'applied' AND processed_at IS NOT NULL
      AND rejection_code IS NULL AND inbox_id IS NOT NULL) OR
    (disposition = 'audit_only' AND processed_at IS NOT NULL
      AND rejection_code IS NULL AND inbox_id IS NULL) OR
    (disposition = 'quarantined' AND processed_at IS NOT NULL
      AND rejection_code IS NOT NULL AND inbox_id IS NULL)
  )
) STRICT;

CREATE TRIGGER trg_quota_event_disposition_insert_received_only
BEFORE INSERT ON quota_event_dispositions
WHEN NEW.disposition != 'received'
  OR NEW.processed_at IS NOT NULL
  OR NEW.rejection_code IS NOT NULL
  OR NEW.inbox_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'quota_event_disposition_must_start_received');
END;

CREATE INDEX idx_quota_event_dispositions_pending
  ON quota_event_dispositions(disposition, received_at, ledger_id, event_id);

CREATE TRIGGER trg_quota_event_disposition_registry_identity_guard
BEFORE INSERT ON quota_event_dispositions
WHEN NOT EXISTS (
  SELECT 1 FROM quota_ledger_registry r
   WHERE r.ledger_key = NEW.ledger_id
     AND r.subscription_id = NEW.subscription_id
)
BEGIN
  SELECT RAISE(ABORT, 'quota_event_disposition_registry_identity_mismatch');
END;

CREATE TRIGGER trg_quota_event_disposition_identity_immutable
BEFORE UPDATE ON quota_event_dispositions
WHEN NEW.id IS NOT OLD.id
  OR NEW.ledger_id IS NOT OLD.ledger_id
  OR NEW.event_id IS NOT OLD.event_id
  OR NEW.event_type IS NOT OLD.event_type
  OR NEW.schema_version IS NOT OLD.schema_version
  OR NEW.subscription_id IS NOT OLD.subscription_id
  OR NEW.idempotency_key IS NOT OLD.idempotency_key
  OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.payload_json IS NOT OLD.payload_json
  OR NEW.received_at IS NOT OLD.received_at
BEGIN
  SELECT RAISE(ABORT, 'quota_event_disposition_identity_is_immutable');
END;

-- Once a disposition is terminal, its outcome evidence is immutable.
-- The identity trigger above protects event/payload identity; this trigger
-- protects the terminal classification and its linked processing evidence.
CREATE TRIGGER trg_quota_event_disposition_terminal_outcome_immutable
BEFORE UPDATE ON quota_event_dispositions
WHEN OLD.disposition != 'received'
  AND (
    NEW.disposition IS NOT OLD.disposition
    OR NEW.inbox_id IS NOT OLD.inbox_id
    OR NEW.processed_at IS NOT OLD.processed_at
    OR NEW.rejection_code IS NOT OLD.rejection_code
  )
BEGIN
  SELECT RAISE(ABORT, 'quota_event_disposition_terminal_outcome_is_immutable');
END;

CREATE TRIGGER trg_quota_event_disposition_transition_guard
BEFORE UPDATE OF disposition ON quota_event_dispositions
WHEN OLD.disposition IS NOT NEW.disposition
BEGIN
  SELECT CASE WHEN NOT (
    OLD.disposition = 'received'
    AND NEW.disposition IN ('applied','audit_only','quarantined')
  ) THEN RAISE(ABORT, 'invalid_quota_event_disposition_transition') END;

  SELECT CASE WHEN NEW.disposition = 'applied' AND NOT EXISTS (
    SELECT 1 FROM quota_event_inbox i
     WHERE i.id = NEW.inbox_id
       AND i.ledger_id = NEW.ledger_id
       AND i.event_id = NEW.event_id
       AND i.subscription_id = NEW.subscription_id
       AND i.event_type = CASE NEW.event_type
         WHEN 'grant.issued' THEN 'quota.grant.issued'
         WHEN 'session.admitted' THEN 'quota.grant.issued'
         WHEN 'grant.settled' THEN 'quota.grant.settled'
         WHEN 'grant.uncertain' THEN 'quota.grant.uncertain'
         WHEN 'ledger.revoked' THEN 'quota.ledger.revoked'
         ELSE '' END
       AND i.schema_version = 2
       AND i.status = 'applied'
  ) THEN RAISE(ABORT, 'quota_event_disposition_requires_applied_inbox') END;
END;

CREATE TRIGGER trg_quota_event_disposition_event_mapping_guard
BEFORE UPDATE OF disposition ON quota_event_dispositions
WHEN NEW.disposition = 'audit_only'
  AND NEW.event_type IN ('grant.issued','session.admitted','grant.settled','grant.uncertain','ledger.revoked')
BEGIN
  SELECT RAISE(ABORT, 'quota_accounting_event_cannot_be_audit_only');
END;

CREATE TRIGGER trg_quota_event_disposition_no_delete
BEFORE DELETE ON quota_event_dispositions
BEGIN
  SELECT RAISE(ABORT, 'quota_event_dispositions_are_immutable');
END;
