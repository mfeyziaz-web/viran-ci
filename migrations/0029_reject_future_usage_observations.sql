-- Reject Stream Usage reports whose observation timestamp is later than receipt.
-- Application preflight provides a clear error; this trigger remains authoritative
-- when a caller bypasses the ingestion service and attempts direct D1 validation.

CREATE TRIGGER trg_usage_batch_observation_not_after_receipt
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status = 'received'
 AND NEW.integrity_status = 'validated'
 AND NEW.observed_at > NEW.received_at
BEGIN
  SELECT RAISE(ABORT, 'usage_observation_after_receipt');
END;
