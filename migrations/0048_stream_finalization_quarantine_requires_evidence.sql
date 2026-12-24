-- VIRAN additive migration 0048: a received Stream Final Watermark cannot be
-- moved directly into quarantine until a durable quarantine-evidence workflow
-- exists. Fail closed rather than allowing a caller to invent a rejection.

CREATE TRIGGER trg_quota_stream_finalization_quarantine_requires_evidence
BEFORE UPDATE OF status ON quota_stream_finalizations
WHEN OLD.status = 'received'
 AND NEW.status = 'quarantined'
BEGIN
  SELECT RAISE(ABORT, 'stream_finalization_quarantine_requires_durable_evidence');
END;
