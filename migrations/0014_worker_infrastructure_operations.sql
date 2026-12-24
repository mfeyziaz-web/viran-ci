-- Persist Cloudflare Worker infrastructure identity and recoverable operations.
-- Existing Worker rows remain unmanaged until a trusted provider verifies ownership.

ALTER TABLE workers ADD COLUMN cloudflare_worker_id TEXT;
ALTER TABLE workers ADD COLUMN latest_uploaded_version_id TEXT;
ALTER TABLE workers ADD COLUMN active_deployment_id TEXT;
ALTER TABLE workers ADD COLUMN active_version_id TEXT;
ALTER TABLE workers ADD COLUMN workers_dev_enabled INTEGER
    CHECK (workers_dev_enabled IS NULL OR workers_dev_enabled IN (0, 1));
ALTER TABLE workers ADD COLUMN previews_enabled INTEGER
    CHECK (previews_enabled IS NULL OR previews_enabled IN (0, 1));
ALTER TABLE workers ADD COLUMN infrastructure_state TEXT NOT NULL DEFAULT 'unmanaged'
    CHECK (infrastructure_state IN (
      'unmanaged',
      'resource_pending',
      'resource_ready',
      'version_pending',
      'version_ready',
      'deployment_pending',
      'deployed',
      'endpoint_pending',
      'endpoint_ready',
      'failed',
      'outcome_unknown'
    ));
ALTER TABLE workers ADD COLUMN infrastructure_checked_at INTEGER;

CREATE UNIQUE INDEX uq_workers_cloudflare_resource
    ON workers(account_id, cloudflare_worker_id)
    WHERE cloudflare_worker_id IS NOT NULL;

CREATE INDEX idx_workers_infrastructure_state
    ON workers(account_id, infrastructure_state, updated_at);

-- A Worker can have only one unresolved infrastructure mutation at a time.
-- outcome_unknown intentionally holds the lock until a read-only reconciliation resolves it.
CREATE TABLE worker_infrastructure_operations (
    id TEXT PRIMARY KEY,
    worker_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    operation_type TEXT NOT NULL CHECK (operation_type IN (
      'resource_create',
      'version_upload',
      'deployment_create',
      'endpoint_enable',
      'endpoint_disable',
      'rollback'
    )),
    state TEXT NOT NULL CHECK (state IN (
      'queued',
      'running',
      'reconciling',
      'outcome_unknown',
      'succeeded',
      'failed',
      'cancelled'
    )),
    idempotency_key TEXT NOT NULL CHECK (
      length(idempotency_key) >= 8 AND length(idempotency_key) <= 128
    ),
    request_fingerprint TEXT NOT NULL CHECK (
      length(request_fingerprint) = 64
      AND request_fingerprint NOT GLOB '*[^0-9a-f]*'
    ),
    operation_marker TEXT CHECK (
      operation_marker IS NULL OR
      (length(operation_marker) BETWEEN 1 AND 1000)
    ),
    target_version_id TEXT CHECK (
      target_version_id IS NULL OR length(target_version_id) = 36
    ),
    remote_worker_id TEXT,
    remote_version_id TEXT CHECK (
      remote_version_id IS NULL OR length(remote_version_id) = 36
    ),
    remote_deployment_id TEXT CHECK (
      remote_deployment_id IS NULL OR length(remote_deployment_id) = 36
    ),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    last_error_code TEXT CHECK (
      last_error_code IS NULL OR length(last_error_code) BETWEEN 1 AND 128
    ),
    started_at INTEGER,
    completed_at INTEGER,
    next_reconcile_at INTEGER,
    last_checked_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(id, worker_id, account_id),
    UNIQUE(worker_id, idempotency_key),
    FOREIGN KEY(worker_id, account_id)
      REFERENCES workers(id, account_id) ON DELETE RESTRICT,
    CHECK (updated_at >= created_at),
    CHECK (
      (state = 'queued' AND started_at IS NULL AND completed_at IS NULL)
      OR
      (state IN ('running','reconciling','outcome_unknown')
        AND started_at IS NOT NULL AND completed_at IS NULL)
      OR
      (state IN ('succeeded','failed','cancelled')
        AND completed_at IS NOT NULL)
    ),
    CHECK (completed_at IS NULL OR completed_at >= created_at)
) STRICT;

CREATE UNIQUE INDEX uq_worker_infrastructure_one_unresolved_operation
    ON worker_infrastructure_operations(worker_id)
    WHERE state IN ('queued','running','reconciling','outcome_unknown');

CREATE INDEX idx_worker_infrastructure_operations_reconcile
    ON worker_infrastructure_operations(state, next_reconcile_at, updated_at)
    WHERE state IN ('reconciling','outcome_unknown');

CREATE INDEX idx_worker_infrastructure_operations_worker_history
    ON worker_infrastructure_operations(worker_id, created_at DESC);

CREATE TABLE worker_infrastructure_operation_events (
    id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL
      REFERENCES worker_infrastructure_operations(id) ON DELETE RESTRICT,
    sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
    event_type TEXT NOT NULL CHECK (event_type IN (
      'created',
      'started',
      'state_changed',
      'remote_observed',
      'reconciled',
      'error_recorded'
    )),
    from_state TEXT CHECK (from_state IS NULL OR from_state IN (
      'queued','running','reconciling','outcome_unknown',
      'succeeded','failed','cancelled'
    )),
    to_state TEXT NOT NULL CHECK (to_state IN (
      'queued','running','reconciling','outcome_unknown',
      'succeeded','failed','cancelled'
    )),
    remote_worker_id TEXT,
    remote_version_id TEXT CHECK (
      remote_version_id IS NULL OR length(remote_version_id) = 36
    ),
    remote_deployment_id TEXT CHECK (
      remote_deployment_id IS NULL OR length(remote_deployment_id) = 36
    ),
    safe_error_code TEXT CHECK (
      safe_error_code IS NULL OR length(safe_error_code) BETWEEN 1 AND 128
    ),
    created_at INTEGER NOT NULL,
    UNIQUE(operation_id, sequence_number)
) STRICT;

CREATE TRIGGER trg_worker_infrastructure_operation_state_transition
BEFORE UPDATE OF state ON worker_infrastructure_operations
WHEN OLD.state != NEW.state
BEGIN
  SELECT CASE WHEN NOT (
    (OLD.state = 'queued' AND NEW.state IN ('running','cancelled')) OR
    (OLD.state = 'running' AND NEW.state IN ('reconciling','outcome_unknown','succeeded','failed')) OR
    (OLD.state = 'reconciling' AND NEW.state IN ('outcome_unknown','succeeded','failed')) OR
    (OLD.state = 'outcome_unknown' AND NEW.state = 'reconciling')
  ) THEN RAISE(ABORT, 'invalid_worker_infrastructure_operation_transition') END;
END;

CREATE TRIGGER trg_worker_infrastructure_operation_identity_immutable
BEFORE UPDATE OF
  worker_id, account_id, operation_type, idempotency_key,
  request_fingerprint, operation_marker, target_version_id, created_at
ON worker_infrastructure_operations
WHEN OLD.worker_id IS NOT NEW.worker_id
  OR OLD.account_id IS NOT NEW.account_id
  OR OLD.operation_type IS NOT NEW.operation_type
  OR OLD.idempotency_key IS NOT NEW.idempotency_key
  OR OLD.request_fingerprint IS NOT NEW.request_fingerprint
  OR OLD.operation_marker IS NOT NEW.operation_marker
  OR OLD.target_version_id IS NOT NEW.target_version_id
  OR OLD.created_at IS NOT NEW.created_at
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_operation_identity_is_immutable');
END;

CREATE TRIGGER trg_worker_infrastructure_event_matches_operation
BEFORE INSERT ON worker_infrastructure_operation_events
WHEN NOT EXISTS (
  SELECT 1
    FROM worker_infrastructure_operations op
   WHERE op.id = NEW.operation_id
     AND op.state = NEW.to_state
     AND (
       (NEW.from_state IS NULL AND NEW.event_type = 'created' AND NEW.sequence_number = 1)
       OR
       (NEW.from_state IS NOT NULL AND NEW.event_type != 'created')
     )
     AND NEW.sequence_number = (
       SELECT COALESCE(MAX(previous.sequence_number), 0) + 1
         FROM worker_infrastructure_operation_events previous
        WHERE previous.operation_id = NEW.operation_id
     )
)
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_event_operation_mismatch');
END;

CREATE TRIGGER trg_worker_infrastructure_events_no_update
BEFORE UPDATE ON worker_infrastructure_operation_events
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_events_are_immutable');
END;

CREATE TRIGGER trg_worker_infrastructure_events_no_delete
BEFORE DELETE ON worker_infrastructure_operation_events
BEGIN
  SELECT RAISE(ABORT, 'worker_infrastructure_events_are_immutable');
END;

CREATE TRIGGER trg_worker_cloudflare_resource_id_immutable
BEFORE UPDATE OF cloudflare_worker_id ON workers
WHEN OLD.cloudflare_worker_id IS NOT NULL
  AND OLD.cloudflare_worker_id IS NOT NEW.cloudflare_worker_id
BEGIN
  SELECT RAISE(ABORT, 'worker_cloudflare_resource_id_is_immutable');
END;
