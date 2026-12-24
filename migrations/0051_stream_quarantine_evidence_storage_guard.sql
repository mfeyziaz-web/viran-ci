-- VIRAN additive migration 0051: fail-closed storage bounds for raw quarantine evidence.
-- The Ed25519 ingress currently accepts at most 16 KiB per body. Keep D1 at
-- the same bound and cap concurrently retained raw evidence to 1,000 rows.
-- This is a hard storage ceiling, not a cleanup scheduler.

CREATE TRIGGER trg_quota_stream_quarantine_evidence_insert_storage_guard
BEFORE INSERT ON quota_stream_quarantine_evidence
WHEN (SELECT COUNT(*) FROM quota_stream_quarantine_evidence) >= 10000
  OR length(CAST(NEW.raw_payload AS BLOB)) > 16384
  OR (
    NEW.raw_payload IS NOT NULL
    AND (
      SELECT COUNT(*)
        FROM quota_stream_quarantine_evidence
       WHERE raw_payload IS NOT NULL
    ) >= 1000
  )
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_quarantine_evidence_storage_limit');
END;
