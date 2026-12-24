-- VIRAN additive migration 0036: a validated Stream report cannot be received
-- before it was observed or before its Lease was issued. This also protects
-- automatic Lease closure, which records the accepted batch receipt timestamp.
CREATE TRIGGER trg_usage_batch_receipt_time_order_guard
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status = 'received'
 AND NEW.integrity_status = 'validated'
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
      FROM quota_leases l
     WHERE l.id = NEW.lease_id
       AND NEW.received_at >= NEW.observed_at
       AND NEW.received_at >= l.issued_at
  ) THEN RAISE(ABORT, 'usage_batch_receipt_before_observation_or_lease_issuance') END;
END;
