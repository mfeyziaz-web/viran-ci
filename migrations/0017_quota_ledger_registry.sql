-- Durable discovery and lifecycle index for one deterministic QuotaLedgerDO per subscription.
-- This registry is not a quota ledger and never stores balances or reservations.

CREATE TABLE quota_ledger_registry (
  subscription_id TEXT PRIMARY KEY
    REFERENCES subscriptions(id) ON DELETE RESTRICT,
  ledger_key TEXT NOT NULL UNIQUE
    CHECK (
      length(ledger_key) BETWEEN 13 AND 141 AND
      ledger_key = 'subscription:' || subscription_id
    ),
  lifecycle_state TEXT NOT NULL DEFAULT 'provisioning'
    CHECK (lifecycle_state IN (
      'provisioning','active','revoked','reconciling','quarantined'
    )),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  last_seen_at INTEGER,
  diagnostic_code TEXT
    CHECK (diagnostic_code IS NULL OR length(diagnostic_code) BETWEEN 1 AND 96),
  CHECK (last_seen_at IS NULL OR (
    last_seen_at >= created_at AND last_seen_at <= updated_at
  ))
) STRICT;

CREATE INDEX idx_quota_ledger_registry_lifecycle
  ON quota_ledger_registry(lifecycle_state, updated_at, subscription_id);

CREATE TRIGGER trg_quota_ledger_registry_identity_immutable
BEFORE UPDATE ON quota_ledger_registry
WHEN NEW.subscription_id IS NOT OLD.subscription_id
  OR NEW.ledger_key IS NOT OLD.ledger_key
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'quota_ledger_registry_identity_is_immutable');
END;

CREATE TRIGGER trg_quota_ledger_registry_transition_guard
BEFORE UPDATE OF lifecycle_state ON quota_ledger_registry
WHEN OLD.lifecycle_state IS NOT NEW.lifecycle_state
BEGIN
  SELECT CASE WHEN NOT (
    (OLD.lifecycle_state = 'provisioning' AND NEW.lifecycle_state IN (
      'active','revoked','reconciling','quarantined'
    )) OR
    (OLD.lifecycle_state = 'active' AND NEW.lifecycle_state IN (
      'revoked','reconciling','quarantined'
    )) OR
    (OLD.lifecycle_state = 'reconciling' AND NEW.lifecycle_state IN (
      'provisioning','active','revoked','quarantined'
    )) OR
    (OLD.lifecycle_state = 'revoked' AND NEW.lifecycle_state = 'reconciling')
  ) THEN RAISE(ABORT, 'invalid_quota_ledger_registry_transition') END;
END;

CREATE TRIGGER trg_quota_ledger_registry_timestamp_monotonic
BEFORE UPDATE ON quota_ledger_registry
WHEN NEW.updated_at < OLD.updated_at
  OR (OLD.last_seen_at IS NOT NULL AND
      (NEW.last_seen_at IS NULL OR NEW.last_seen_at < OLD.last_seen_at))
BEGIN
  SELECT RAISE(ABORT, 'quota_ledger_registry_timestamp_regression');
END;

CREATE TRIGGER trg_quota_ledger_registry_no_delete
BEFORE DELETE ON quota_ledger_registry
BEGIN
  SELECT RAISE(ABORT, 'quota_ledger_registry_is_immutable');
END;
