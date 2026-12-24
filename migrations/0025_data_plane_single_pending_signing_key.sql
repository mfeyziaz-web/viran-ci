-- Permit at most one unresolved signing-key enrollment/rotation per Source.
-- This serializes key lifecycle transitions and prevents multiple competing
-- pending rotations from being activated out of order.

CREATE UNIQUE INDEX uq_data_plane_signing_key_pending
  ON data_plane_signing_keys(source_instance_id)
  WHERE status = 'pending';
