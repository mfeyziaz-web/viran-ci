-- VIRAN Quota DO -> D1 final settlement schema draft, version 2.
-- DRAFT ONLY. NOT A MIGRATION. Apply only after docs/sql/core-platform-schema.draft.sql
-- on a disposable SQLite database. This file covers quota_do_final only.
-- Data Plane stream accounting is intentionally unchanged and must be integrated
-- in a separate reviewed step before any production migration.
-- All byte counters are integer bytes; timestamps are UTC Unix milliseconds.

ALTER TABLE quota_leases ADD COLUMN reporting_mode TEXT
  CHECK (reporting_mode IS NULL OR reporting_mode IN ('data_plane_stream','quota_do_final'));
ALTER TABLE quota_leases ADD COLUMN session_id TEXT;
ALTER TABLE quota_leases ADD COLUMN source_instance_id TEXT;
ALTER TABLE quota_leases ADD COLUMN measurement_epoch TEXT;
ALTER TABLE quota_leases ADD COLUMN reporting_cutoff_at INTEGER
  CHECK (reporting_cutoff_at IS NULL OR reporting_cutoff_at >= issued_at);
ALTER TABLE quota_leases ADD COLUMN reporting_state TEXT NOT NULL DEFAULT 'not_applicable'
  CHECK (reporting_state IN ('pending','uncertain','finalized','quarantined','not_applicable'));
ALTER TABLE quota_leases ADD COLUMN reservation_state TEXT NOT NULL DEFAULT 'not_applicable'
  CHECK (reservation_state IN ('held','released','not_applicable'));
ALTER TABLE quota_leases ADD COLUMN reservation_held_bytes INTEGER NOT NULL DEFAULT 0
  CHECK (reservation_held_bytes >= 0 AND reservation_held_bytes <= 9007199254740991);
ALTER TABLE quota_leases ADD COLUMN reservation_released_at INTEGER;

CREATE INDEX idx_quota_leases_reporting_mode_state
  ON quota_leases(reporting_mode, reporting_state, reservation_state);

-- New leases must declare an explicit accounting owner and immutable measurement
-- identity. Legacy rows remain NULL/not_applicable and are not auto-backfilled.
CREATE TRIGGER trg_quota_lease_v2_mode_guard
BEFORE INSERT ON quota_leases
WHEN NEW.reporting_mode IS NOT 'quota_do_final'
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_v2_requires_supported_reporting_mode');
END;

CREATE TRIGGER trg_quota_lease_v2_insert_guard
BEFORE INSERT ON quota_leases
WHEN NEW.reporting_mode = 'quota_do_final'
BEGIN
  SELECT CASE WHEN
    NEW.session_id IS NULL OR length(NEW.session_id) = 0 OR
    NEW.source_instance_id IS NULL OR length(NEW.source_instance_id) = 0 OR
    NEW.measurement_epoch IS NULL OR length(NEW.measurement_epoch) = 0 OR
    NEW.reporting_cutoff_at IS NULL OR
    NEW.reporting_cutoff_at < NEW.expires_at OR
    NEW.consumed_reported_bytes != 0 OR
    NEW.reporting_state != 'pending' OR
    NEW.reservation_state != 'held' OR
    NEW.reservation_held_bytes != NEW.granted_bytes OR
    NEW.remaining_bytes != NEW.granted_bytes OR
    NEW.status != 'active' OR
    NOT EXISTS (
      SELECT 1 FROM subscriptions s
       WHERE s.id = NEW.subscription_id
         AND s.status = 'active'
         AND s.used_bytes <= s.quota_bytes - s.reserved_bytes - NEW.granted_bytes
         AND (s.expires_at IS NULL OR NEW.expires_at <= s.expires_at)
    )
  THEN RAISE(ABORT, 'quota_do_lease_requires_complete_initial_state') END;
END;

CREATE TRIGGER trg_quota_do_lease_reserve
AFTER INSERT ON quota_leases
WHEN NEW.reporting_mode = 'quota_do_final'
BEGIN
  UPDATE subscriptions
     SET reserved_bytes = reserved_bytes + NEW.reservation_held_bytes,
         updated_at = NEW.issued_at
   WHERE id = NEW.subscription_id;
END;

CREATE TRIGGER trg_quota_lease_v2_identity_immutable
BEFORE UPDATE OF reporting_mode, session_id, source_instance_id,
                 measurement_epoch, reporting_cutoff_at ON quota_leases
WHEN OLD.reporting_mode IS NOT NEW.reporting_mode
  OR OLD.session_id IS NOT NEW.session_id
  OR OLD.source_instance_id IS NOT NEW.source_instance_id
  OR OLD.measurement_epoch IS NOT NEW.measurement_epoch
  OR OLD.reporting_cutoff_at IS NOT NEW.reporting_cutoff_at
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_reporting_identity_is_immutable');
END;

CREATE TRIGGER trg_quota_do_lease_state_guard
BEFORE UPDATE ON quota_leases
WHEN OLD.reporting_mode = 'quota_do_final'
BEGIN
  SELECT CASE WHEN
    NEW.reporting_mode IS NOT OLD.reporting_mode OR
    NEW.session_id IS NOT OLD.session_id OR
    NEW.source_instance_id IS NOT OLD.source_instance_id OR
    NEW.measurement_epoch IS NOT OLD.measurement_epoch OR
    NEW.reporting_cutoff_at IS NOT OLD.reporting_cutoff_at
  THEN RAISE(ABORT, 'quota_do_lease_identity_is_immutable') END;

  SELECT CASE WHEN NEW.reporting_state != OLD.reporting_state AND NOT (
    (OLD.reporting_state = 'pending' AND NEW.reporting_state IN ('uncertain','finalized','quarantined')) OR
    (OLD.reporting_state = 'uncertain' AND NEW.reporting_state IN ('finalized','quarantined'))
  ) THEN RAISE(ABORT, 'invalid_quota_do_reporting_state_transition') END;

  SELECT CASE WHEN NEW.reservation_state != OLD.reservation_state AND NOT (
    OLD.reservation_state = 'held' AND NEW.reservation_state = 'released' AND
    NEW.reservation_held_bytes = 0 AND
    NEW.reporting_state = 'finalized' AND
    NEW.reservation_released_at IS NOT NULL AND
    EXISTS (SELECT 1 FROM quota_grant_settlements s WHERE s.grant_id = OLD.id)
  ) THEN RAISE(ABORT, 'invalid_quota_do_reservation_state_transition') END;

  SELECT CASE WHEN NEW.reservation_held_bytes != OLD.reservation_held_bytes AND NOT (
    OLD.reservation_state = 'held' AND NEW.reservation_state = 'released' AND
    NEW.reservation_held_bytes = 0 AND
    NEW.reporting_state = 'finalized' AND
    EXISTS (SELECT 1 FROM quota_grant_settlements s WHERE s.grant_id = OLD.id)
  ) THEN RAISE(ABORT, 'quota_do_reservation_cannot_be_rewritten') END;

  SELECT CASE WHEN NEW.consumed_reported_bytes != OLD.consumed_reported_bytes AND NOT EXISTS (
    SELECT 1 FROM quota_grant_settlements s
     WHERE s.grant_id = OLD.id
       AND NEW.consumed_reported_bytes = OLD.consumed_reported_bytes + s.reported_bytes
       AND NEW.reporting_state = 'finalized'
  ) THEN RAISE(ABORT, 'quota_do_consumption_requires_final_settlement') END;

  SELECT CASE WHEN NEW.status != OLD.status AND NOT (
    OLD.status = 'active' AND NEW.status IN ('expired','revoked') OR
    OLD.status = 'active' AND NEW.status = 'exhausted' AND
      EXISTS (SELECT 1 FROM quota_grant_settlements s WHERE s.grant_id = OLD.id)
  ) THEN RAISE(ABORT, 'invalid_quota_do_lease_status_transition') END;

  SELECT CASE WHEN NEW.remaining_bytes > OLD.remaining_bytes
    THEN RAISE(ABORT, 'quota_do_remaining_bytes_cannot_increase') END;
END;

CREATE TABLE quota_event_inbox (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL CHECK (length(ledger_id) > 0),
  event_id INTEGER NOT NULL CHECK (event_id > 0),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'quota.grant.issued','quota.grant.settled',
    'quota.grant.uncertain','quota.ledger.revoked'
  )),
  schema_version INTEGER NOT NULL CHECK (schema_version >= 2),
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  aggregate_id TEXT NOT NULL CHECK (length(aggregate_id) > 0),
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','applied','quarantined')),
  received_at INTEGER NOT NULL,
  processed_at INTEGER,
  rejection_code TEXT,
  UNIQUE(ledger_id, event_id),
  CHECK (
    (status = 'received' AND processed_at IS NULL AND rejection_code IS NULL) OR
    (status = 'applied' AND processed_at IS NOT NULL AND rejection_code IS NULL) OR
    (status = 'quarantined' AND processed_at IS NOT NULL AND rejection_code IS NOT NULL)
  )
) STRICT;
CREATE INDEX idx_quota_event_inbox_pending
  ON quota_event_inbox(status, received_at, ledger_id, event_id);

CREATE TRIGGER trg_quota_event_inbox_identity_immutable
BEFORE UPDATE ON quota_event_inbox
WHEN OLD.id IS NOT NEW.id
  OR OLD.ledger_id IS NOT NEW.ledger_id
  OR OLD.event_id IS NOT NEW.event_id
  OR OLD.event_type IS NOT NEW.event_type
  OR OLD.schema_version IS NOT NEW.schema_version
  OR OLD.subscription_id IS NOT NEW.subscription_id
  OR OLD.aggregate_id IS NOT NEW.aggregate_id
  OR OLD.idempotency_key IS NOT NEW.idempotency_key
  OR OLD.payload_hash IS NOT NEW.payload_hash
  OR OLD.payload_json IS NOT NEW.payload_json
  OR OLD.received_at IS NOT NEW.received_at
BEGIN
  SELECT RAISE(ABORT, 'quota_event_inbox_identity_is_immutable');
END;
CREATE TRIGGER trg_quota_event_inbox_transition_guard
BEFORE UPDATE OF status ON quota_event_inbox
WHEN OLD.status != NEW.status
BEGIN
  SELECT CASE WHEN NOT (
    OLD.status = 'received' AND NEW.status IN ('applied','quarantined')
  ) THEN RAISE(ABORT, 'invalid_quota_event_inbox_transition') END;

  SELECT CASE WHEN NEW.status = 'applied' AND (
    (OLD.event_type = 'quota.grant.issued' AND NOT EXISTS (
      SELECT 1 FROM quota_leases l
       WHERE l.id = OLD.aggregate_id
         AND l.subscription_id = OLD.subscription_id
         AND l.reporting_mode = 'quota_do_final'
    )) OR
    (OLD.event_type = 'quota.grant.settled' AND NOT EXISTS (
      SELECT 1 FROM quota_grant_settlements s
       WHERE s.inbox_id = OLD.id AND s.grant_id = OLD.aggregate_id
    )) OR
    (OLD.event_type = 'quota.grant.uncertain' AND NOT EXISTS (
      SELECT 1 FROM quota_leases l
       WHERE l.id = OLD.aggregate_id
         AND l.subscription_id = OLD.subscription_id
         AND l.reporting_mode = 'quota_do_final'
         AND l.reporting_state = 'uncertain'
    )) OR
    (OLD.event_type = 'quota.ledger.revoked' AND (
      OLD.aggregate_id != OLD.subscription_id OR EXISTS (
        SELECT 1 FROM quota_leases l
         WHERE l.subscription_id = OLD.subscription_id
           AND l.reporting_mode = 'quota_do_final'
           AND l.status = 'active'
      )
    ))
  ) THEN RAISE(ABORT, 'quota_event_cannot_be_applied_without_domain_state') END;
END;
CREATE TRIGGER trg_quota_event_inbox_no_delete
BEFORE DELETE ON quota_event_inbox
BEGIN
  SELECT RAISE(ABORT, 'quota_event_inbox_is_immutable');
END;

CREATE TABLE quota_event_conflicts (
  id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL,
  event_id INTEGER NOT NULL CHECK (event_id > 0),
  original_inbox_id TEXT REFERENCES quota_event_inbox(id) ON DELETE RESTRICT,
  conflicting_idempotency_key TEXT NOT NULL,
  original_payload_hash TEXT,
  conflicting_payload_hash TEXT NOT NULL CHECK (
    length(conflicting_payload_hash) = 64 AND
    conflicting_payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  conflict_code TEXT NOT NULL CHECK (length(conflict_code) > 0),
  conflicting_payload_json TEXT NOT NULL CHECK (json_valid(conflicting_payload_json)),
  observed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_quota_event_conflicts_ledger_event
  ON quota_event_conflicts(ledger_id, event_id, observed_at);
CREATE TRIGGER trg_quota_event_conflicts_no_update
BEFORE UPDATE ON quota_event_conflicts
BEGIN
  SELECT RAISE(ABORT, 'quota_event_conflicts_are_immutable');
END;
CREATE TRIGGER trg_quota_event_conflicts_no_delete
BEFORE DELETE ON quota_event_conflicts
BEGIN
  SELECT RAISE(ABORT, 'quota_event_conflicts_are_immutable');
END;

CREATE TABLE quota_reservation_releases (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL REFERENCES quota_leases(id) ON DELETE RESTRICT,
  subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
  released_bytes INTEGER NOT NULL CHECK (
    released_bytes > 0 AND released_bytes <= 9007199254740991
  ),
  reason TEXT NOT NULL CHECK (reason IN (
    'quota_do_settlement_unused','stream_final_watermark',
    'expiry_after_cutoff','operator_reconciliation'
  )),
  source_event_key TEXT NOT NULL UNIQUE,
  released_at INTEGER NOT NULL,
  FOREIGN KEY(lease_id) REFERENCES quota_leases(id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX uq_quota_reservation_release_final
  ON quota_reservation_releases(lease_id)
  WHERE reason = 'quota_do_settlement_unused';
CREATE TRIGGER trg_quota_reservation_releases_no_update
BEFORE UPDATE ON quota_reservation_releases
BEGIN
  SELECT RAISE(ABORT, 'quota_reservation_releases_are_immutable');
END;
CREATE TRIGGER trg_quota_reservation_releases_no_delete
BEFORE DELETE ON quota_reservation_releases
BEGIN
  SELECT RAISE(ABORT, 'quota_reservation_releases_are_immutable');
END;

CREATE TABLE quota_grant_settlements (
  grant_id TEXT PRIMARY KEY REFERENCES quota_leases(id) ON DELETE RESTRICT,
  inbox_id TEXT NOT NULL UNIQUE REFERENCES quota_event_inbox(id) ON DELETE RESTRICT,
  subscription_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source_instance_id TEXT NOT NULL,
  measurement_epoch TEXT NOT NULL,
  report_id TEXT NOT NULL UNIQUE,
  bytes_up INTEGER NOT NULL CHECK (bytes_up >= 0 AND bytes_up <= 9007199254740991),
  bytes_down INTEGER NOT NULL CHECK (bytes_down >= 0 AND bytes_down <= 9007199254740991),
  reported_bytes INTEGER NOT NULL CHECK (reported_bytes >= 0 AND reported_bytes <= 9007199254740991),
  observed_at INTEGER NOT NULL,
  settled_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  CHECK (reported_bytes = bytes_up + bytes_down),
  FOREIGN KEY(grant_id, subscription_id, assignment_id)
    REFERENCES quota_leases(id, subscription_id, assignment_id) ON DELETE RESTRICT,
  FOREIGN KEY(assignment_id, subscription_id, worker_id)
    REFERENCES worker_assignments(id, subscription_id, worker_id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER trg_quota_do_settlement_insert_guard
BEFORE INSERT ON quota_grant_settlements
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
      FROM quota_leases l
      JOIN quota_event_inbox i ON i.id = NEW.inbox_id
     WHERE l.id = NEW.grant_id
       AND l.reporting_mode = 'quota_do_final'
       AND l.reporting_state IN ('pending','uncertain')
       AND l.reservation_state = 'held'
       AND l.reservation_held_bytes >= NEW.reported_bytes
       AND l.subscription_id = NEW.subscription_id
       AND l.assignment_id = NEW.assignment_id
       AND l.worker_id = NEW.worker_id
       AND l.session_id = NEW.session_id
       AND l.source_instance_id = NEW.source_instance_id
       AND l.measurement_epoch = NEW.measurement_epoch
       AND NEW.observed_at >= l.issued_at
       AND NEW.settled_at >= l.issued_at
       AND NEW.observed_at <= NEW.settled_at
       AND NEW.settled_at <= NEW.received_at
       AND NEW.observed_at <= l.expires_at
       AND NEW.received_at <= l.reporting_cutoff_at
       AND i.event_type = 'quota.grant.settled'
       AND i.schema_version = 2
       AND i.subscription_id = NEW.subscription_id
       AND i.status = 'received'
       AND i.payload_hash = NEW.payload_hash
  ) THEN RAISE(ABORT, 'quota_do_settlement_identity_or_window_mismatch') END;

  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM subscriptions s
     WHERE s.id = NEW.subscription_id
       AND s.used_bytes <= s.quota_bytes - NEW.reported_bytes
       AND s.reserved_bytes >= (
         SELECT reservation_held_bytes FROM quota_leases WHERE id = NEW.grant_id
       )
  ) THEN RAISE(ABORT, 'quota_do_settlement_subscription_quota_or_reservation_invalid') END;
END;

CREATE TRIGGER trg_quota_do_settlement_apply
AFTER INSERT ON quota_grant_settlements
BEGIN
  INSERT INTO quota_reservation_releases (
    id, lease_id, subscription_id, released_bytes, reason, source_event_key, released_at
  )
  SELECT
    'release:' || NEW.grant_id,
    l.id,
    l.subscription_id,
    l.reservation_held_bytes - NEW.reported_bytes,
    'quota_do_settlement_unused',
    'quota-do-settled:' || NEW.grant_id,
    NEW.settled_at
  FROM quota_leases l
  WHERE l.id = NEW.grant_id
    AND l.reservation_held_bytes > NEW.reported_bytes;

  UPDATE subscriptions
     SET used_bytes = used_bytes + NEW.reported_bytes,
         reserved_bytes = reserved_bytes - (
           SELECT reservation_held_bytes FROM quota_leases WHERE id = NEW.grant_id
         ),
         updated_at = NEW.received_at
   WHERE id = NEW.subscription_id;

  UPDATE quota_leases
     SET consumed_reported_bytes = consumed_reported_bytes + NEW.reported_bytes,
         remaining_bytes = 0,
         status = CASE WHEN status = 'active' THEN 'exhausted' ELSE status END,
         closed_at = COALESCE(closed_at, NEW.settled_at),
         reporting_state = 'finalized',
         reservation_state = 'released',
         reservation_held_bytes = 0,
         reservation_released_at = NEW.settled_at
   WHERE id = NEW.grant_id;

  UPDATE quota_event_inbox
     SET status = 'applied', processed_at = NEW.received_at
   WHERE id = NEW.inbox_id AND status = 'received';
END;

CREATE TRIGGER trg_usage_batch_rejects_do_final_lease
BEFORE INSERT ON usage_batches
WHEN EXISTS (
  SELECT 1 FROM quota_leases
   WHERE id = NEW.lease_id AND reporting_mode = 'quota_do_final'
)
BEGIN
  SELECT RAISE(ABORT, 'quota_do_final_lease_rejects_stream_usage_batches');
END;

-- Important boundaries:
-- * This draft does not create the Dispatcher or process grant.issued events.
-- * Application code must atomically insert the issued inbox event and lease.
-- * Same ledger/event key + same hash is a duplicate; different hash must be
--   recorded in quota_event_conflicts and must never mutate the original inbox.
-- * Legacy leases are intentionally not backfilled.
-- * The existing data_plane_stream trigger path is not yet revised here.
-- * A future stream migration must make subscription.reserved_bytes reconcile
--   across both legacy/stream leases and DO-final leases before deployment.

CREATE TRIGGER trg_quota_grant_settlements_no_update
BEFORE UPDATE ON quota_grant_settlements
BEGIN
  SELECT RAISE(ABORT, 'quota_grant_settlements_are_immutable');
END;
CREATE TRIGGER trg_quota_grant_settlements_no_delete
BEFORE DELETE ON quota_grant_settlements
BEGIN
  SELECT RAISE(ABORT, 'quota_grant_settlements_are_immutable');
END;
