-- VIRAN additive migration 0047: a Final Watermark cannot be marked applied
-- by a direct status update. The applied transition is valid only after the
-- matching Lease finalization and reservation-release ledger are durable.

CREATE TRIGGER trg_quota_stream_finalization_applied_requires_release_evidence
BEFORE UPDATE OF status ON quota_stream_finalizations
WHEN OLD.status = 'received'
 AND NEW.status = 'applied'
 AND NOT (
   NEW.processed_at = OLD.received_at
   AND NEW.rejection_code IS NULL
   AND EXISTS (
     SELECT 1
       FROM quota_leases l
      WHERE l.id = OLD.lease_id
        AND l.reporting_mode = 'data_plane_stream'
        AND l.reporting_state = 'finalized'
        AND l.reservation_state = 'released'
        AND l.reservation_held_bytes = 0
        AND l.reservation_released_at = OLD.received_at
   )
   AND EXISTS (
     SELECT 1
       FROM quota_reservation_releases r
      WHERE r.lease_id = OLD.lease_id
        AND r.reason = 'stream_final_watermark'
        AND r.source_event_key = 'stream-final:' || OLD.lease_id
        AND r.released_at = OLD.received_at
   )
 )
BEGIN
  SELECT RAISE(ABORT, 'stream_finalization_applied_requires_release_evidence');
END;
