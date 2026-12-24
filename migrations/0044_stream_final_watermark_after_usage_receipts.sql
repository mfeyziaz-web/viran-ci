-- VIRAN additive migration 0044: the Stream final watermark must be received
-- no earlier than every validated Usage batch it closes out.
DROP TRIGGER IF EXISTS trg_quota_stream_finalization_insert_guard;

CREATE TRIGGER trg_quota_stream_finalization_insert_guard
BEFORE INSERT ON quota_stream_finalizations
BEGIN
  SELECT CASE WHEN NEW.received_at < NEW.observed_at
    OR EXISTS (
      SELECT 1 FROM quota_leases l
       WHERE l.id=NEW.lease_id
         AND NEW.received_at < l.issued_at
    )
    THEN RAISE(ABORT, 'stream_finalization_receipt_before_observation_or_lease_issuance') END;

  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM quota_leases l
     WHERE l.id=NEW.lease_id
       AND l.reporting_mode='data_plane_stream'
       AND l.reporting_state IN ('pending','uncertain')
       AND l.reservation_state='held'
       AND l.subscription_id=NEW.subscription_id
       AND l.assignment_id=NEW.assignment_id
       AND l.worker_id=NEW.worker_id
       AND l.session_id=NEW.session_id
       AND l.source_instance_id=NEW.source_instance_id
       AND l.measurement_epoch=NEW.measurement_epoch
       AND NEW.observed_at >= l.issued_at
       AND NEW.observed_at <= COALESCE(l.closed_at,l.expires_at)
       AND NEW.received_at <= l.reporting_cutoff_at
       AND NEW.received_at >= COALESCE((
         SELECT MAX(b.received_at)
           FROM usage_batches b
          WHERE b.lease_id=l.id
            AND b.integrity_status='validated'
            AND b.accounting_applied=1
       ), l.issued_at)
       AND NEW.final_reported_bytes=l.consumed_reported_bytes
       AND NOT EXISTS (SELECT 1 FROM usage_batches pending
         WHERE pending.lease_id=l.id
           AND pending.integrity_status IN ('received','quarantined'))
       AND NEW.final_bytes_up=COALESCE((
         SELECT SUM(b.bytes_up) FROM usage_batches b
          WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1
       ),0)
       AND NEW.final_bytes_down=COALESCE((
         SELECT SUM(b.bytes_down) FROM usage_batches b
          WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1
       ),0)
       AND (
         (NEW.final_sequence_number=-1 AND NOT EXISTS (
           SELECT 1 FROM usage_batches b WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1
         ))
         OR
         (NEW.final_sequence_number>=0
          AND (SELECT COUNT(*) FROM usage_batches b
                WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1)
              = NEW.final_sequence_number+1
          AND (SELECT MIN(sequence_number) FROM usage_batches b
                WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1)=0
          AND (SELECT MAX(sequence_number) FROM usage_batches b
                WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1)
              = NEW.final_sequence_number)
       )
  ) THEN RAISE(ABORT, 'stream_final_watermark_incomplete_or_mismatched') END;
END;
