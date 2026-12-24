-- VIRAN durable Data Plane usage stream identity
-- Version: 0007
-- Additive only; safe for fresh isolated VIRAN D1 databases.
-- Legacy rows retain an explicit legacy stream identity.

ALTER TABLE usage_batches
  ADD COLUMN source_instance_id TEXT NOT NULL DEFAULT 'legacy';

ALTER TABLE usage_batches
  ADD COLUMN measurement_epoch TEXT NOT NULL DEFAULT 'legacy';

CREATE INDEX idx_usage_batches_source_stream
  ON usage_batches(lease_id, source_instance_id, measurement_epoch, sequence_number);
