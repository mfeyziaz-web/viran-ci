-- VIRAN additive migration 0046: finalization records must enter through the
-- verified receipt path. A caller cannot insert a pre-quarantined or already
-- applied watermark to bypass the normal durable processing transition.

CREATE TRIGGER trg_quota_stream_finalization_must_start_received
BEFORE INSERT ON quota_stream_finalizations
WHEN NEW.status != 'received'
  OR NEW.processed_at IS NOT NULL
  OR NEW.rejection_code IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_finalization_must_start_received');
END;
