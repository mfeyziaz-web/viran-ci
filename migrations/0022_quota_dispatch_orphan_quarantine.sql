-- Durable quarantine evidence for Outbox events that cannot be associated
-- with a trusted quota_ledger_registry row.
--
-- This table intentionally has no foreign key to quota_ledger_registry or
-- subscriptions: the missing/forged identity is precisely why the event must
-- be quarantined. It stores untrusted claims as evidence, never as authority.

CREATE TABLE quota_dispatch_orphan_quarantine (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL
    CHECK (length(ledger_id) BETWEEN 1 AND 256),
  event_id INTEGER NOT NULL CHECK (event_id > 0),
  event_type TEXT NOT NULL
    CHECK (length(event_type) BETWEEN 1 AND 256),
  schema_version INTEGER
    CHECK (schema_version IS NULL OR schema_version BETWEEN 0 AND 2147483647),
  claimed_subscription_id TEXT
    CHECK (claimed_subscription_id IS NULL OR
      length(claimed_subscription_id) BETWEEN 1 AND 128),
  detail_event_id TEXT
    CHECK (detail_event_id IS NULL OR length(detail_event_id) BETWEEN 1 AND 512),
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  payload_json TEXT NOT NULL
    CHECK (length(payload_json) BETWEEN 1 AND 65536),
  quarantine_code TEXT NOT NULL
    CHECK (length(quarantine_code) BETWEEN 1 AND 96),
  observed_at INTEGER NOT NULL CHECK (observed_at >= 0),
  UNIQUE (ledger_id, event_id, payload_hash)
) STRICT;

CREATE INDEX idx_quota_dispatch_orphan_quarantine_ledger_event
  ON quota_dispatch_orphan_quarantine(ledger_id, event_id, observed_at);

CREATE TRIGGER trg_quota_dispatch_orphan_quarantine_no_update
BEFORE UPDATE ON quota_dispatch_orphan_quarantine
BEGIN
  SELECT RAISE(ABORT, 'quota_dispatch_orphan_quarantine_is_immutable');
END;

CREATE TRIGGER trg_quota_dispatch_orphan_quarantine_no_delete
BEFORE DELETE ON quota_dispatch_orphan_quarantine
BEGIN
  SELECT RAISE(ABORT, 'quota_dispatch_orphan_quarantine_is_immutable');
END;
