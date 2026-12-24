-- VIRAN usage batch deletion guard
-- Version: 0030
-- A received Usage batch is an immutable audit record. It must not be
-- removable after receipt, whether it is still pending or already accounted.

CREATE TRIGGER trg_usage_batch_no_delete
BEFORE DELETE ON usage_batches
BEGIN
  SELECT RAISE(ABORT, 'usage_batch_is_immutable_after_receipt');
END;
