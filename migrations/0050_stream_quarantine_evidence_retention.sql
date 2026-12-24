-- VIRAN additive migration 0050: bounded raw evidence for Stream quarantine.
-- Keep immutable audit metadata indefinitely; allow only one-way raw-payload
-- redaction after the seven-day evidence window. No lease/accounting authority
-- is granted by rows in this table.

CREATE TABLE quota_stream_quarantine_evidence (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  evidence_key TEXT NOT NULL UNIQUE
    CHECK (length(evidence_key) BETWEEN 1 AND 256),
  claimed_lease_id TEXT NOT NULL
    CHECK (length(claimed_lease_id) BETWEEN 1 AND 128),
  claimed_source_instance_id TEXT
    CHECK (claimed_source_instance_id IS NULL OR
      length(claimed_source_instance_id) BETWEEN 1 AND 128),
  signing_key_id TEXT
    CHECK (signing_key_id IS NULL OR length(signing_key_id) BETWEEN 1 AND 128),
  signing_key_version INTEGER
    CHECK (signing_key_version IS NULL OR signing_key_version > 0),
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 64),
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  raw_payload TEXT,
  signature TEXT,
  quarantine_code TEXT NOT NULL
    CHECK (length(quarantine_code) BETWEEN 1 AND 96),
  received_at INTEGER NOT NULL CHECK (received_at >= 0),
  raw_payload_expires_at INTEGER NOT NULL
    CHECK (raw_payload_expires_at = received_at + 604800),
  raw_payload_redacted_at INTEGER,
  CHECK (
    (raw_payload IS NOT NULL
      AND length(CAST(raw_payload AS BLOB)) BETWEEN 1 AND 65536
      AND signature IS NOT NULL
      AND length(CAST(signature AS BLOB)) BETWEEN 1 AND 1024
      AND raw_payload_redacted_at IS NULL)
    OR
    (raw_payload IS NULL AND signature IS NULL
      AND raw_payload_redacted_at IS NOT NULL
      AND raw_payload_redacted_at >= raw_payload_expires_at)
  )
) STRICT;

CREATE INDEX idx_quota_stream_quarantine_evidence_lease_time
  ON quota_stream_quarantine_evidence(claimed_lease_id, received_at);

CREATE INDEX idx_quota_stream_quarantine_evidence_retention
  ON quota_stream_quarantine_evidence(raw_payload_expires_at)
  WHERE raw_payload IS NOT NULL;

-- Evidence identity and audit metadata are immutable. The only permitted
-- update is one-way redaction of the raw payload and signature after expiry.
CREATE TRIGGER trg_quota_stream_quarantine_evidence_update_guard
BEFORE UPDATE ON quota_stream_quarantine_evidence
WHEN OLD.raw_payload IS NULL
  OR NEW.raw_payload IS NOT NULL
  OR NEW.signature IS NOT NULL
  OR NEW.raw_payload_redacted_at IS NULL
  OR NEW.raw_payload_redacted_at < OLD.raw_payload_expires_at
  OR NEW.id IS NOT OLD.id
  OR NEW.evidence_key IS NOT OLD.evidence_key
  OR NEW.claimed_lease_id IS NOT OLD.claimed_lease_id
  OR NEW.claimed_source_instance_id IS NOT OLD.claimed_source_instance_id
  OR NEW.signing_key_id IS NOT OLD.signing_key_id
  OR NEW.signing_key_version IS NOT OLD.signing_key_version
  OR NEW.event_type IS NOT OLD.event_type
  OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.quarantine_code IS NOT OLD.quarantine_code
  OR NEW.received_at IS NOT OLD.received_at
  OR NEW.raw_payload_expires_at IS NOT OLD.raw_payload_expires_at
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_quarantine_evidence_update_not_permitted');
END;

CREATE TRIGGER trg_quota_stream_quarantine_evidence_no_delete
BEFORE DELETE ON quota_stream_quarantine_evidence
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_quarantine_evidence_is_retained');
END;
