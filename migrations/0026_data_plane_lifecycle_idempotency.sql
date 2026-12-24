-- Durable idempotency for Data Plane enrollment, rotation and challenge completion.
-- The caller supplies stable IDs and the 32-byte nonce so a retry can reproduce
-- the original challenge without storing nonce plaintext in D1.

ALTER TABLE data_plane_key_challenges
  ADD COLUMN operation_id TEXT
    CHECK (operation_id IS NULL OR length(operation_id) BETWEEN 8 AND 128);

ALTER TABLE data_plane_key_challenges
  ADD COLUMN request_fingerprint TEXT
    CHECK (request_fingerprint IS NULL OR
      (length(request_fingerprint) = 64 AND request_fingerprint NOT GLOB '*[^0-9a-f]*'));

ALTER TABLE data_plane_key_challenges
  ADD COLUMN completion_operation_id TEXT
    CHECK (completion_operation_id IS NULL OR
      length(completion_operation_id) BETWEEN 8 AND 128);

ALTER TABLE data_plane_key_challenges
  ADD COLUMN completion_fingerprint TEXT
    CHECK (completion_fingerprint IS NULL OR
      (length(completion_fingerprint) = 64 AND completion_fingerprint NOT GLOB '*[^0-9a-f]*'));

ALTER TABLE data_plane_key_challenges
  ADD COLUMN completion_result TEXT
    CHECK (completion_result IS NULL OR completion_result IN ('activated','rotated'));

CREATE UNIQUE INDEX uq_data_plane_challenge_operation
  ON data_plane_key_challenges(operation_id)
  WHERE operation_id IS NOT NULL;

CREATE UNIQUE INDEX uq_data_plane_challenge_completion_operation
  ON data_plane_key_challenges(completion_operation_id)
  WHERE completion_operation_id IS NOT NULL;

CREATE TRIGGER trg_data_plane_challenge_idempotency_insert_guard
BEFORE INSERT ON data_plane_key_challenges
WHEN (NEW.operation_id IS NULL) != (NEW.request_fingerprint IS NULL)
  OR NEW.completion_operation_id IS NOT NULL
  OR NEW.completion_fingerprint IS NOT NULL
  OR NEW.completion_result IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'data_plane_challenge_idempotency_metadata_invalid');
END;

CREATE TRIGGER trg_data_plane_challenge_idempotency_update_guard
BEFORE UPDATE ON data_plane_key_challenges
WHEN NEW.operation_id IS NOT OLD.operation_id
  OR NEW.request_fingerprint IS NOT OLD.request_fingerprint
  OR (OLD.completion_operation_id IS NOT NULL
      AND (NEW.completion_operation_id IS NOT OLD.completion_operation_id
        OR NEW.completion_fingerprint IS NOT OLD.completion_fingerprint
        OR NEW.completion_result IS NOT OLD.completion_result))
  OR ((NEW.completion_operation_id IS NULL) != (NEW.completion_fingerprint IS NULL))
  OR ((NEW.completion_operation_id IS NULL) != (NEW.completion_result IS NULL))
  OR (NEW.completion_operation_id IS NOT NULL
      AND (OLD.result != 'pending' OR NEW.result != 'verified'))
  OR (NEW.result = 'verified' AND NEW.operation_id IS NOT NULL
      AND NEW.completion_operation_id IS NULL)
  OR (NEW.completion_operation_id IS NOT NULL
      AND ((NEW.purpose = 'enrollment' AND NEW.completion_result != 'activated')
        OR (NEW.purpose = 'rotation' AND NEW.completion_result != 'rotated')))
BEGIN
  SELECT RAISE(ABORT, 'data_plane_challenge_idempotency_metadata_immutable');
END;
