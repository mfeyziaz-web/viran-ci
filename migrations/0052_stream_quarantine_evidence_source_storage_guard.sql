-- VIRAN additive migration 0052: isolate Stream quarantine evidence storage by source.
-- Keep the existing global ceilings from migration 0051. A non-null source
-- may retain at most 100 raw rows and 1,000 total rows (including redacted
-- audit metadata). Rows without an authenticated/claimed source remain
-- bounded by the global guard and do not share a synthetic NULL-source quota.

CREATE TRIGGER trg_quota_stream_quarantine_evidence_source_storage_guard
BEFORE INSERT ON quota_stream_quarantine_evidence
WHEN NEW.claimed_source_instance_id IS NOT NULL
  AND (
    (
      NEW.raw_payload IS NOT NULL
      AND (
        SELECT COUNT(*)
          FROM quota_stream_quarantine_evidence
         WHERE claimed_source_instance_id = NEW.claimed_source_instance_id
           AND raw_payload IS NOT NULL
      ) >= 100
    )
    OR (
      SELECT COUNT(*)
        FROM quota_stream_quarantine_evidence
       WHERE claimed_source_instance_id = NEW.claimed_source_instance_id
    ) >= 1000
  )
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_quarantine_evidence_source_storage_limit');
END;
