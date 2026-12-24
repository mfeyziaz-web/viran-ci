-- Bind every Data Plane Stream Lease to the exact Ed25519 key trusted at issuance.
-- The pin is immutable. During rotation, only this pinned key may verify reports
-- for the Lease; a verify_only key is accepted only through its verify_until.
-- Cryptographic signature verification remains an application responsibility.

CREATE TABLE data_plane_lease_signing_key_pins (
  lease_id TEXT PRIMARY KEY
    REFERENCES quota_leases(id) ON DELETE RESTRICT,
  source_instance_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  pinned_at INTEGER NOT NULL CHECK (pinned_at >= 0),
  FOREIGN KEY (key_id, source_instance_id, key_version)
    REFERENCES data_plane_signing_keys(key_id, source_instance_id, key_version)
    ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_data_plane_lease_key_pins_source_key
  ON data_plane_lease_signing_key_pins(source_instance_id, key_id, key_version);

CREATE TRIGGER trg_data_plane_lease_key_pin_insert_guard
BEFORE INSERT ON data_plane_lease_signing_key_pins
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
      FROM quota_leases l
      JOIN workers w
        ON w.id = l.worker_id
      JOIN data_plane_source_instances s
        ON s.source_instance_id = NEW.source_instance_id
       AND s.worker_id = l.worker_id
       AND s.account_id = w.account_id
      JOIN data_plane_signing_keys k
        ON k.key_id = NEW.key_id
       AND k.source_instance_id = s.source_instance_id
       AND k.key_version = NEW.key_version
     WHERE l.id = NEW.lease_id
       AND l.reporting_mode = 'data_plane_stream'
       AND l.source_instance_id = NEW.source_instance_id
       AND l.status = 'active'
       AND l.reporting_state = 'pending'
       AND l.reservation_state = 'held'
       AND NEW.pinned_at = l.issued_at
       AND s.status = 'active'
       AND k.status = 'active'
       AND k.activated_at IS NOT NULL
       AND k.activated_at <= NEW.pinned_at
  ) THEN RAISE(ABORT, 'data_plane_lease_key_pin_identity_or_state_mismatch') END;
END;

CREATE TRIGGER trg_data_plane_lease_key_pin_no_update
BEFORE UPDATE ON data_plane_lease_signing_key_pins
BEGIN
  SELECT RAISE(ABORT, 'data_plane_lease_key_pins_are_immutable');
END;

CREATE TRIGGER trg_data_plane_lease_key_pin_no_delete
BEFORE DELETE ON data_plane_lease_signing_key_pins
BEGIN
  SELECT RAISE(ABORT, 'data_plane_lease_key_pins_are_immutable');
END;

-- A report can only be authenticated with the key pinned to its Lease.
-- Key rotation preserves old-Lease verification only while that exact key is
-- verify_only and the report arrives no later than its verification deadline.
CREATE TRIGGER trg_usage_batch_requires_pinned_ed25519_key
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status = 'received'
 AND NEW.integrity_status = 'validated'
 AND EXISTS (
   SELECT 1 FROM quota_leases l
    WHERE l.id = NEW.lease_id AND l.reporting_mode = 'data_plane_stream'
 )
 AND NOT EXISTS (
   SELECT 1
     FROM quota_leases l
     JOIN data_plane_lease_signing_key_pins p
       ON p.lease_id = l.id
      AND p.source_instance_id = NEW.source_instance_id
     JOIN data_plane_source_instances s
       ON s.source_instance_id = p.source_instance_id
     JOIN data_plane_signing_keys k
       ON k.key_id = p.key_id
      AND k.source_instance_id = p.source_instance_id
      AND k.key_version = p.key_version
    WHERE l.id = NEW.lease_id
      AND l.source_instance_id = NEW.source_instance_id
      AND s.status = 'active'
      AND (
        k.status = 'active'
        OR (k.status = 'verify_only'
            AND k.verify_until IS NOT NULL
            AND NEW.received_at <= k.verify_until)
      )
 )
BEGIN
  SELECT RAISE(ABORT, 'usage_batch_requires_pinned_active_or_verify_only_key');
END;

-- Final Watermarks carry a key version. It must match the immutable Lease pin;
-- a caller cannot choose a different key version at finalization time.
CREATE TRIGGER trg_quota_stream_finalization_requires_pinned_ed25519_key
BEFORE INSERT ON quota_stream_finalizations
WHEN NOT EXISTS (
  SELECT 1
    FROM quota_leases l
    JOIN data_plane_lease_signing_key_pins p
      ON p.lease_id = l.id
     AND p.source_instance_id = NEW.source_instance_id
    JOIN data_plane_source_instances s
      ON s.source_instance_id = p.source_instance_id
    JOIN data_plane_signing_keys k
      ON k.key_id = p.key_id
     AND k.source_instance_id = p.source_instance_id
     AND k.key_version = p.key_version
   WHERE l.id = NEW.lease_id
     AND l.source_instance_id = NEW.source_instance_id
     AND p.key_version = NEW.signature_key_version
     AND s.status = 'active'
     AND (
       k.status = 'active'
       OR (k.status = 'verify_only'
           AND k.verify_until IS NOT NULL
           AND NEW.received_at <= k.verify_until)
     )
)
BEGIN
  SELECT RAISE(ABORT, 'stream_finalization_requires_pinned_ed25519_key');
END;
