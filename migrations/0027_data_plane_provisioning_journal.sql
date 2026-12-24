-- Durable, value-free journal for multi-step Data Plane runtime provisioning.
-- Never persist secret text or private key material in this journal.

CREATE TABLE data_plane_provisioning_journal (
  operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 8 AND 128),
  binding_name TEXT NOT NULL CHECK (length(binding_name) BETWEEN 1 AND 128),
  source_instance_id TEXT NOT NULL
    REFERENCES data_plane_source_instances(source_instance_id) ON DELETE RESTRICT,
  worker_id TEXT NOT NULL,
  binding_kind TEXT NOT NULL
    CHECK (binding_kind IN ('secret_text','secret_key','durable_object')),
  desired_value_sha256 TEXT
    CHECK (desired_value_sha256 IS NULL OR
      (length(desired_value_sha256) = 64 AND desired_value_sha256 NOT GLOB '*[^0-9a-f]*')),
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned','applying','applied','outcome_unknown','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  last_attempt_at INTEGER,
  applied_at INTEGER,
  reconciled_at INTEGER,
  last_result_code TEXT
    CHECK (last_result_code IS NULL OR length(last_result_code) BETWEEN 1 AND 96),
  PRIMARY KEY (operation_id, binding_name),
  UNIQUE (operation_id, binding_name, source_instance_id, worker_id),
  CHECK (
    (status = 'applied' AND applied_at IS NOT NULL)
    OR (status != 'applied' AND applied_at IS NULL)
  ),
  CHECK (last_attempt_at IS NULL OR last_attempt_at <= updated_at),
  CHECK (applied_at IS NULL OR applied_at <= updated_at),
  CHECK (reconciled_at IS NULL OR reconciled_at <= updated_at)
) STRICT;

CREATE INDEX idx_data_plane_provisioning_journal_recovery
  ON data_plane_provisioning_journal(status, updated_at, operation_id);

CREATE INDEX idx_data_plane_provisioning_journal_source
  ON data_plane_provisioning_journal(source_instance_id, created_at);

CREATE TRIGGER trg_data_plane_provisioning_journal_insert_guard
BEFORE INSERT ON data_plane_provisioning_journal
WHEN NOT EXISTS (
  SELECT 1 FROM data_plane_source_instances s
   WHERE s.source_instance_id = NEW.source_instance_id
     AND s.worker_id = NEW.worker_id
)
BEGIN
  SELECT RAISE(ABORT, 'data_plane_provisioning_journal_worker_mismatch');
END;

CREATE TRIGGER trg_data_plane_provisioning_journal_identity_immutable
BEFORE UPDATE ON data_plane_provisioning_journal
WHEN NEW.operation_id IS NOT OLD.operation_id
  OR NEW.binding_name IS NOT OLD.binding_name
  OR NEW.source_instance_id IS NOT OLD.source_instance_id
  OR NEW.worker_id IS NOT OLD.worker_id
  OR NEW.binding_kind IS NOT OLD.binding_kind
  OR NEW.desired_value_sha256 IS NOT OLD.desired_value_sha256
  OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'data_plane_provisioning_journal_identity_immutable');
END;

CREATE TRIGGER trg_data_plane_provisioning_journal_transition_guard
BEFORE UPDATE OF status ON data_plane_provisioning_journal
WHEN OLD.status IS NOT NEW.status
BEGIN
  SELECT CASE WHEN NOT (
    (OLD.status = 'planned' AND NEW.status = 'applying')
    OR (OLD.status = 'failed' AND NEW.status = 'applying')
    OR (OLD.status = 'applying' AND NEW.status IN ('applied','outcome_unknown','failed'))
    OR (OLD.status = 'outcome_unknown' AND NEW.status IN ('applied','planned'))
  ) THEN RAISE(ABORT, 'invalid_data_plane_provisioning_journal_transition') END;
END;

CREATE TRIGGER trg_data_plane_provisioning_journal_monotonic
BEFORE UPDATE ON data_plane_provisioning_journal
WHEN NEW.updated_at < OLD.updated_at
  OR NEW.attempt_count < OLD.attempt_count
  OR (OLD.applied_at IS NOT NULL AND NEW.applied_at IS NOT OLD.applied_at)
BEGIN
  SELECT RAISE(ABORT, 'data_plane_provisioning_journal_monotonicity_violation');
END;
