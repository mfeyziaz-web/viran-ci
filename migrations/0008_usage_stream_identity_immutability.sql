-- VIRAN usage batch stream identity immutability
-- Version: 0008
-- Prevent source stream identity from being rewritten after receipt.

DROP TRIGGER IF EXISTS trg_usage_batch_state_guard;

CREATE TRIGGER trg_usage_batch_state_guard
BEFORE UPDATE ON usage_batches
WHEN OLD.integrity_status != 'received'
  OR NEW.id IS NOT OLD.id
  OR NEW.batch_id IS NOT OLD.batch_id
  OR NEW.subscription_id IS NOT OLD.subscription_id
  OR NEW.assignment_id IS NOT OLD.assignment_id
  OR NEW.worker_id IS NOT OLD.worker_id
  OR NEW.lease_id IS NOT OLD.lease_id
  OR NEW.sequence_number IS NOT OLD.sequence_number
  OR NEW.bytes_up IS NOT OLD.bytes_up
  OR NEW.bytes_down IS NOT OLD.bytes_down
  OR NEW.billable_bytes IS NOT OLD.billable_bytes
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.received_at IS NOT OLD.received_at
  OR NEW.idempotency_key IS NOT OLD.idempotency_key
  OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.source_instance_id IS NOT OLD.source_instance_id
  OR NEW.measurement_epoch IS NOT OLD.measurement_epoch
BEGIN
    SELECT RAISE(ABORT, 'usage_batch_is_immutable_after_receipt');
END;
