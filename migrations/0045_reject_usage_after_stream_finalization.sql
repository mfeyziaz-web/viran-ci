-- VIRAN additive migration 0045: a finalized Stream cannot accept new Usage batches.
-- Final Watermark is the durable completeness boundary for the Lease. Rejecting
-- later inserts prevents a post-finalization pending row from appearing after
-- the reservation has already been released.

CREATE TRIGGER trg_usage_batch_rejects_finalized_stream
BEFORE INSERT ON usage_batches
WHEN EXISTS (
  SELECT 1
    FROM quota_leases l
   WHERE l.id = NEW.lease_id
     AND l.reporting_mode = 'data_plane_stream'
     AND l.reporting_state = 'finalized'
)
BEGIN
  SELECT RAISE(ABORT, 'usage_batch_after_stream_finalization');
END;
