-- Strengthen Worker infrastructure operation identity and audit-chain integrity.
-- This migration is additive; existing operation rows and events are preserved.

CREATE TRIGGER trg_worker_infrastructure_remote_identity_immutable
BEFORE UPDATE OF remote_worker_id, remote_version_id, remote_deployment_id
ON worker_infrastructure_operations
WHEN (OLD.remote_worker_id IS NOT NULL AND OLD.remote_worker_id IS NOT NEW.remote_worker_id)
  OR (OLD.remote_version_id IS NOT NULL AND OLD.remote_version_id IS NOT NEW.remote_version_id)
  OR (OLD.remote_deployment_id IS NOT NULL AND OLD.remote_deployment_id IS NOT NEW.remote_deployment_id)
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_remote_identity_is_immutable');
END;

CREATE TRIGGER trg_worker_infrastructure_event_chain_guard
BEFORE INSERT ON worker_infrastructure_operation_events
WHEN NEW.from_state IS NOT NULL
 AND NOT EXISTS (
   SELECT 1
     FROM worker_infrastructure_operation_events previous
    WHERE previous.operation_id = NEW.operation_id
      AND previous.sequence_number = NEW.sequence_number - 1
      AND previous.to_state = NEW.from_state
 )
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_event_chain_mismatch');
END;

CREATE TRIGGER trg_worker_infrastructure_event_remote_identity_guard
BEFORE INSERT ON worker_infrastructure_operation_events
WHEN NOT EXISTS (
  SELECT 1
    FROM worker_infrastructure_operations op
   WHERE op.id = NEW.operation_id
     AND (NEW.remote_worker_id IS NULL OR NEW.remote_worker_id = op.remote_worker_id)
     AND (NEW.remote_version_id IS NULL OR NEW.remote_version_id = op.remote_version_id)
     AND (NEW.remote_deployment_id IS NULL OR NEW.remote_deployment_id = op.remote_deployment_id)
 )
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_event_remote_identity_mismatch');
END;
