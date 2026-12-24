-- Durable singleton cursor and fencing lease for scheduled quota Outbox orchestration.
-- The cursor is advanced only after each bounded ledger dispatch attempt. A crash
-- before cursor advancement safely replays that ledger; per-ledger dispatch is idempotent.
CREATE TABLE quota_outbox_scheduler_state (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  cursor_subscription_id TEXT
    REFERENCES quota_ledger_registry(subscription_id) ON DELETE RESTRICT,
  lease_token TEXT UNIQUE,
  lease_until INTEGER NOT NULL DEFAULT 0
    CHECK (lease_until >= 0 AND lease_until <= 9007199254740991),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK (
    (lease_token IS NULL AND lease_until = 0) OR
    (lease_token IS NOT NULL AND length(lease_token) BETWEEN 16 AND 128
      AND lease_until > 0)
  )
) STRICT;

CREATE TRIGGER trg_quota_outbox_scheduler_state_identity_immutable
BEFORE UPDATE ON quota_outbox_scheduler_state
WHEN NEW.singleton_id IS NOT OLD.singleton_id
BEGIN
  SELECT RAISE(ABORT, 'quota_outbox_scheduler_state_identity_is_immutable');
END;

CREATE TRIGGER trg_quota_outbox_scheduler_state_owner_guard
BEFORE UPDATE OF lease_token, lease_until ON quota_outbox_scheduler_state
WHEN OLD.lease_token IS NOT NEW.lease_token
  AND NEW.lease_token IS NOT NULL
  AND OLD.lease_token IS NOT NULL
  AND OLD.lease_until > NEW.updated_at
BEGIN
  SELECT RAISE(ABORT, 'quota_outbox_scheduler_lease_is_still_held');
END;

CREATE TRIGGER trg_quota_outbox_scheduler_state_timestamp_monotonic
BEFORE UPDATE ON quota_outbox_scheduler_state
WHEN NEW.updated_at < OLD.updated_at
BEGIN
  SELECT RAISE(ABORT, 'quota_outbox_scheduler_timestamp_regression');
END;

CREATE TRIGGER trg_quota_outbox_scheduler_state_no_delete
BEFORE DELETE ON quota_outbox_scheduler_state
BEGIN
  SELECT RAISE(ABORT, 'quota_outbox_scheduler_state_is_retained');
END;

-- Supports the scheduler's active/revoked keyset scan in subscription_id order.
CREATE INDEX idx_quota_ledger_registry_scheduler_scan
  ON quota_ledger_registry(subscription_id)
  WHERE lifecycle_state IN ('active', 'revoked');
