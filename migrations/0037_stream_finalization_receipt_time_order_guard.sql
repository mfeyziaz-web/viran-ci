-- VIRAN additive migration 0037: a Stream final watermark must be received
-- no earlier than its observation timestamp or the Lease issuance timestamp.
-- The D1 insert boundary protects reservation release and finalization from
-- chronologically impossible signed reports.
CREATE TRIGGER trg_quota_stream_finalization_receipt_time_order_guard
BEFORE INSERT ON quota_stream_finalizations
WHEN EXISTS (
  SELECT 1
    FROM quota_leases l
   WHERE l.id = NEW.lease_id
     AND (
       NEW.received_at < NEW.observed_at
       OR NEW.received_at < l.issued_at
     )
)
BEGIN
  SELECT RAISE(ABORT, 'stream_finalization_receipt_before_observation_or_lease_issuance');
END;
