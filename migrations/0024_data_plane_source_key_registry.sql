-- VIRAN Data Plane Source and Ed25519 public-key registry.
-- This migration creates metadata only. Private signing keys remain in Worker
-- Secret bindings; no Stream Lease issuance or Usage ingestion is enabled here.

CREATE TABLE data_plane_source_instances (
  source_instance_id TEXT PRIMARY KEY
    CHECK (length(source_instance_id) BETWEEN 16 AND 128),
  account_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioning'
    CHECK (status IN ('provisioning','active','suspended','quarantined','revoked')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  activated_at INTEGER,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  suspended_at INTEGER,
  revoked_at INTEGER,
  status_reason_code TEXT
    CHECK (status_reason_code IS NULL OR length(status_reason_code) BETWEEN 1 AND 96),
  created_by_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  UNIQUE (source_instance_id, account_id, worker_id),
  FOREIGN KEY (worker_id, account_id)
    REFERENCES workers(id, account_id) ON DELETE RESTRICT,
  CHECK (
    (status = 'provisioning' AND activated_at IS NULL AND revoked_at IS NULL)
    OR
    (status = 'active' AND activated_at IS NOT NULL AND revoked_at IS NULL)
    OR
    (status = 'suspended' AND activated_at IS NOT NULL
      AND suspended_at IS NOT NULL AND revoked_at IS NULL)
    OR
    (status = 'quarantined' AND revoked_at IS NULL)
    OR
    (status = 'revoked' AND revoked_at IS NOT NULL)
  ),
  CHECK (activated_at IS NULL OR (activated_at >= created_at AND activated_at <= updated_at)),
  CHECK (suspended_at IS NULL OR (suspended_at >= created_at AND suspended_at <= updated_at)),
  CHECK (revoked_at IS NULL OR (revoked_at >= created_at AND revoked_at <= updated_at))
) STRICT;

-- A Worker can have one live or unresolved Source. Revoked identities remain
-- historical and do not prevent a newly provisioned Source with a new ID.
CREATE UNIQUE INDEX uq_data_plane_source_operational_worker
  ON data_plane_source_instances(worker_id)
  WHERE status IN ('provisioning','active','suspended','quarantined');

CREATE INDEX idx_data_plane_source_account_status
  ON data_plane_source_instances(account_id, status, updated_at);

CREATE TRIGGER trg_data_plane_source_insert_guard
BEFORE INSERT ON data_plane_source_instances
WHEN NEW.status != 'provisioning'
BEGIN
  SELECT RAISE(ABORT, 'data_plane_source_must_start_provisioning');
END;

CREATE TRIGGER trg_data_plane_source_identity_immutable
BEFORE UPDATE ON data_plane_source_instances
WHEN NEW.source_instance_id IS NOT OLD.source_instance_id
  OR NEW.account_id IS NOT OLD.account_id
  OR NEW.worker_id IS NOT OLD.worker_id
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.created_by_user_id IS NOT OLD.created_by_user_id
BEGIN
  SELECT RAISE(ABORT, 'data_plane_source_identity_is_immutable');
END;

CREATE TRIGGER trg_data_plane_source_transition_guard
BEFORE UPDATE OF status ON data_plane_source_instances
WHEN OLD.status IS NOT NEW.status
BEGIN
  SELECT CASE WHEN NOT (
    (OLD.status = 'provisioning' AND NEW.status IN ('active','quarantined','revoked'))
    OR (OLD.status = 'active' AND NEW.status IN ('suspended','quarantined','revoked'))
    OR (OLD.status = 'suspended' AND NEW.status IN ('active','quarantined','revoked'))
    OR (OLD.status = 'quarantined' AND NEW.status IN ('active','suspended','revoked'))
  ) THEN RAISE(ABORT, 'invalid_data_plane_source_transition') END;

  SELECT CASE WHEN NEW.status = 'active' AND NOT EXISTS (
    SELECT 1 FROM data_plane_signing_keys k
     WHERE k.source_instance_id = NEW.source_instance_id
       AND k.status = 'active'
  ) THEN RAISE(ABORT, 'data_plane_source_activation_requires_active_key') END;

  SELECT CASE WHEN NEW.status = 'revoked' AND EXISTS (
    SELECT 1 FROM data_plane_signing_keys k
     WHERE k.source_instance_id = NEW.source_instance_id
       AND k.status != 'revoked'
  ) THEN RAISE(ABORT, 'data_plane_source_revocation_requires_key_revocation') END;
END;

CREATE TRIGGER trg_data_plane_source_timestamp_monotonic
BEFORE UPDATE ON data_plane_source_instances
WHEN NEW.updated_at < OLD.updated_at
  OR (OLD.activated_at IS NOT NULL
      AND (NEW.activated_at IS NULL OR NEW.activated_at != OLD.activated_at))
  OR (OLD.revoked_at IS NOT NULL
      AND (NEW.revoked_at IS NULL OR NEW.revoked_at != OLD.revoked_at))
BEGIN
  SELECT RAISE(ABORT, 'data_plane_source_timestamp_or_activation_regression');
END;

CREATE TABLE data_plane_signing_keys (
  key_id TEXT PRIMARY KEY
    CHECK (length(key_id) BETWEEN 16 AND 128),
  source_instance_id TEXT NOT NULL
    REFERENCES data_plane_source_instances(source_instance_id) ON DELETE RESTRICT,
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  algorithm TEXT NOT NULL CHECK (algorithm = 'Ed25519'),
  public_key_raw BLOB NOT NULL
    CHECK (typeof(public_key_raw) = 'blob' AND length(public_key_raw) = 32),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','active','verify_only','revoked')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  activated_at INTEGER,
  verify_until INTEGER,
  revoked_at INTEGER,
  status_reason_code TEXT
    CHECK (status_reason_code IS NULL OR length(status_reason_code) BETWEEN 1 AND 96),
  UNIQUE (source_instance_id, key_version),
  UNIQUE (key_id, source_instance_id),
  UNIQUE (key_id, source_instance_id, key_version),
  CHECK (
    (status = 'pending' AND activated_at IS NULL
      AND verify_until IS NULL AND revoked_at IS NULL)
    OR
    (status = 'active' AND activated_at IS NOT NULL
      AND verify_until IS NULL AND revoked_at IS NULL)
    OR
    (status = 'verify_only' AND activated_at IS NOT NULL
      AND verify_until IS NOT NULL AND verify_until > activated_at
      AND revoked_at IS NULL)
    OR
    (status = 'revoked' AND revoked_at IS NOT NULL)
  ),
  CHECK (activated_at IS NULL OR activated_at >= created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT;

CREATE UNIQUE INDEX uq_data_plane_signing_key_active
  ON data_plane_signing_keys(source_instance_id)
  WHERE status = 'active';

CREATE INDEX idx_data_plane_signing_key_source_status
  ON data_plane_signing_keys(source_instance_id, status, key_version);

CREATE TRIGGER trg_data_plane_signing_key_insert_guard
BEFORE INSERT ON data_plane_signing_keys
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances s
     WHERE s.source_instance_id = NEW.source_instance_id
       AND s.status IN ('provisioning','active')
  ) THEN RAISE(ABORT, 'data_plane_key_source_not_enrollable') END;

  SELECT CASE WHEN NEW.key_version <= COALESCE((
    SELECT MAX(key_version) FROM data_plane_signing_keys
     WHERE source_instance_id = NEW.source_instance_id
  ), 0) THEN RAISE(ABORT, 'data_plane_key_version_must_increase') END;
END;

CREATE TRIGGER trg_data_plane_signing_key_insert_status_guard
BEFORE INSERT ON data_plane_signing_keys
WHEN NEW.status != 'pending'
BEGIN
  SELECT RAISE(ABORT, 'data_plane_signing_key_must_start_pending');
END;

CREATE TRIGGER trg_data_plane_signing_key_identity_immutable
BEFORE UPDATE ON data_plane_signing_keys
WHEN NEW.key_id IS NOT OLD.key_id
  OR NEW.source_instance_id IS NOT OLD.source_instance_id
  OR NEW.key_version IS NOT OLD.key_version
  OR NEW.algorithm IS NOT OLD.algorithm
  OR NEW.public_key_raw IS NOT OLD.public_key_raw
  OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.verify_until IS NOT NULL AND NEW.verify_until IS NOT OLD.verify_until)
BEGIN
  SELECT RAISE(ABORT, 'data_plane_signing_key_identity_is_immutable');
END;

CREATE TRIGGER trg_data_plane_signing_key_transition_guard
BEFORE UPDATE OF status ON data_plane_signing_keys
WHEN OLD.status IS NOT NEW.status
BEGIN
  SELECT CASE WHEN NOT (
    (OLD.status = 'pending' AND NEW.status IN ('active','revoked'))
    OR (OLD.status = 'active' AND NEW.status IN ('verify_only','revoked'))
    OR (OLD.status = 'verify_only' AND NEW.status = 'revoked')
  ) THEN RAISE(ABORT, 'invalid_data_plane_signing_key_transition') END;

  SELECT CASE WHEN NEW.status = 'active' AND NOT EXISTS (
    SELECT 1
      FROM data_plane_key_challenges c
      JOIN data_plane_source_instances s
        ON s.source_instance_id = c.source_instance_id
     WHERE c.key_id = NEW.key_id
       AND c.source_instance_id = NEW.source_instance_id
       AND c.key_version = NEW.key_version
       AND c.result = 'verified'
       AND ((s.status = 'provisioning' AND c.purpose = 'enrollment')
         OR (s.status = 'active' AND c.purpose = 'rotation'))
  ) THEN RAISE(ABORT, 'data_plane_key_activation_requires_verified_challenge') END;
END;

CREATE TRIGGER trg_data_plane_signing_key_timestamp_monotonic
BEFORE UPDATE ON data_plane_signing_keys
WHEN (OLD.activated_at IS NOT NULL
      AND (NEW.activated_at IS NULL OR NEW.activated_at != OLD.activated_at))
  OR (OLD.revoked_at IS NOT NULL
      AND (NEW.revoked_at IS NULL OR NEW.revoked_at != OLD.revoked_at))
BEGIN
  SELECT RAISE(ABORT, 'data_plane_signing_key_timestamp_regression');
END;

CREATE TABLE data_plane_key_challenges (
  challenge_id TEXT PRIMARY KEY
    CHECK (length(challenge_id) BETWEEN 16 AND 128),
  source_instance_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('enrollment','rotation')),
  nonce_hash TEXT NOT NULL
    CHECK (length(nonce_hash) = 64 AND nonce_hash NOT GLOB '*[^0-9a-f]*'),
  contract_version INTEGER NOT NULL CHECK (contract_version > 0),
  issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  consumed_at INTEGER,
  result TEXT NOT NULL DEFAULT 'pending'
    CHECK (result IN ('pending','verified','rejected','expired')),
  FOREIGN KEY (key_id, source_instance_id, key_version)
    REFERENCES data_plane_signing_keys(key_id, source_instance_id, key_version)
    ON DELETE RESTRICT,
  CHECK (
    (result = 'pending' AND consumed_at IS NULL)
    OR
    (result IN ('verified','rejected') AND consumed_at IS NOT NULL
      AND consumed_at >= issued_at AND consumed_at <= expires_at)
    OR
    (result = 'expired' AND consumed_at IS NOT NULL
      AND consumed_at >= expires_at)
  )
) STRICT;

CREATE UNIQUE INDEX uq_data_plane_key_pending_challenge
  ON data_plane_key_challenges(key_id)
  WHERE result = 'pending';

CREATE UNIQUE INDEX uq_data_plane_key_verified_challenge
  ON data_plane_key_challenges(key_id)
  WHERE result = 'verified';

CREATE INDEX idx_data_plane_key_challenge_expiry
  ON data_plane_key_challenges(result, expires_at);

CREATE TRIGGER trg_data_plane_key_challenge_insert_guard
BEFORE INSERT ON data_plane_key_challenges
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
      FROM data_plane_signing_keys k
      JOIN data_plane_source_instances s
        ON s.source_instance_id = k.source_instance_id
     WHERE k.key_id = NEW.key_id
       AND k.source_instance_id = NEW.source_instance_id
       AND k.key_version = NEW.key_version
       AND k.status = 'pending'
       AND ((NEW.purpose = 'enrollment' AND s.status = 'provisioning')
         OR (NEW.purpose = 'rotation' AND s.status = 'active'))
  ) THEN RAISE(ABORT, 'data_plane_key_challenge_target_mismatch') END;
END;

CREATE TRIGGER trg_data_plane_key_challenge_initial_state_guard
BEFORE INSERT ON data_plane_key_challenges
WHEN NEW.result != 'pending' OR NEW.consumed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'data_plane_key_challenge_must_start_pending');
END;

CREATE TRIGGER trg_data_plane_key_challenge_identity_immutable
BEFORE UPDATE ON data_plane_key_challenges
WHEN NEW.challenge_id IS NOT OLD.challenge_id
  OR NEW.source_instance_id IS NOT OLD.source_instance_id
  OR NEW.key_id IS NOT OLD.key_id
  OR NEW.key_version IS NOT OLD.key_version
  OR NEW.purpose IS NOT OLD.purpose
  OR NEW.nonce_hash IS NOT OLD.nonce_hash
  OR NEW.contract_version IS NOT OLD.contract_version
  OR NEW.issued_at IS NOT OLD.issued_at
  OR NEW.expires_at IS NOT OLD.expires_at
  OR OLD.result != 'pending'
  OR NEW.result = 'pending'
BEGIN
  SELECT RAISE(ABORT, 'data_plane_key_challenge_is_immutable_after_result');
END;

CREATE TRIGGER trg_data_plane_key_challenge_result_guard
BEFORE UPDATE OF result ON data_plane_key_challenges
WHEN OLD.result IS NOT NEW.result
BEGIN
  SELECT CASE WHEN NOT (
    OLD.result = 'pending'
    AND NEW.result IN ('verified','rejected','expired')
  ) THEN RAISE(ABORT, 'invalid_data_plane_key_challenge_transition') END;
END;

CREATE TABLE data_plane_source_events (
  event_id TEXT PRIMARY KEY
    CHECK (length(event_id) BETWEEN 16 AND 128),
  event_dedupe_key TEXT NOT NULL UNIQUE
    CHECK (length(event_dedupe_key) BETWEEN 16 AND 256),
  source_instance_id TEXT NOT NULL
    REFERENCES data_plane_source_instances(source_instance_id) ON DELETE RESTRICT,
  key_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN (
    'source_created','source_activated','source_suspended','source_resumed',
    'source_quarantined','source_revoked','key_registered','challenge_verified',
    'key_activated','key_rotated','key_verify_only','key_revoked',
    'lease_key_pinned','source_provisioning_failed','key_provisioning_failed'
  )),
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin','system','provisioner')),
  actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  operation_id TEXT NOT NULL CHECK (length(operation_id) BETWEEN 8 AND 128),
  reason_code TEXT
    CHECK (reason_code IS NULL OR length(reason_code) BETWEEN 1 AND 96),
  safe_metadata_json TEXT
    CHECK (safe_metadata_json IS NULL OR
      (length(safe_metadata_json) <= 8192 AND json_valid(safe_metadata_json))),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  FOREIGN KEY (key_id, source_instance_id)
    REFERENCES data_plane_signing_keys(key_id, source_instance_id) ON DELETE RESTRICT,
  CHECK (
    (actor_type = 'admin' AND actor_user_id IS NOT NULL)
    OR (actor_type IN ('system','provisioner') AND actor_user_id IS NULL)
  ),
  CHECK (
    (event_type LIKE 'source_%' AND key_id IS NULL)
    OR (event_type NOT LIKE 'source_%' AND key_id IS NOT NULL)
  )
) STRICT;

CREATE INDEX idx_data_plane_source_events_source_time
  ON data_plane_source_events(source_instance_id, occurred_at);

CREATE INDEX idx_data_plane_source_events_key_time
  ON data_plane_source_events(key_id, occurred_at)
  WHERE key_id IS NOT NULL;

CREATE TRIGGER trg_data_plane_source_event_matches_state
BEFORE INSERT ON data_plane_source_events
WHEN
  (NEW.event_type = 'source_created' AND NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances
     WHERE source_instance_id = NEW.source_instance_id AND status = 'provisioning'
  ))
  OR (NEW.event_type = 'source_activated' AND NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances
     WHERE source_instance_id = NEW.source_instance_id AND status = 'active'
  ))
  OR (NEW.event_type = 'source_suspended' AND NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances
     WHERE source_instance_id = NEW.source_instance_id AND status = 'suspended'
  ))
  OR (NEW.event_type = 'source_resumed' AND NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances
     WHERE source_instance_id = NEW.source_instance_id AND status = 'active'
  ))
  OR (NEW.event_type = 'source_quarantined' AND NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances
     WHERE source_instance_id = NEW.source_instance_id AND status = 'quarantined'
  ))
  OR (NEW.event_type = 'source_revoked' AND NOT EXISTS (
    SELECT 1 FROM data_plane_source_instances
     WHERE source_instance_id = NEW.source_instance_id AND status = 'revoked'
  ))
  OR (NEW.event_type = 'key_registered' AND NOT EXISTS (
    SELECT 1 FROM data_plane_signing_keys
     WHERE key_id = NEW.key_id AND source_instance_id = NEW.source_instance_id
       AND status = 'pending'
  ))
  OR (NEW.event_type = 'challenge_verified' AND NOT EXISTS (
    SELECT 1 FROM data_plane_key_challenges
     WHERE key_id = NEW.key_id AND source_instance_id = NEW.source_instance_id
       AND result = 'verified'
  ))
  OR (NEW.event_type IN ('key_activated','key_rotated') AND NOT EXISTS (
    SELECT 1 FROM data_plane_signing_keys
     WHERE key_id = NEW.key_id AND source_instance_id = NEW.source_instance_id
       AND status = 'active'
  ))
  OR (NEW.event_type = 'key_verify_only' AND NOT EXISTS (
    SELECT 1 FROM data_plane_signing_keys
     WHERE key_id = NEW.key_id AND source_instance_id = NEW.source_instance_id
       AND status = 'verify_only'
  ))
  OR (NEW.event_type = 'key_revoked' AND NOT EXISTS (
    SELECT 1 FROM data_plane_signing_keys
     WHERE key_id = NEW.key_id AND source_instance_id = NEW.source_instance_id
       AND status = 'revoked'
  ))
BEGIN
  SELECT RAISE(ABORT, 'data_plane_source_event_state_mismatch');
END;

CREATE TRIGGER trg_data_plane_source_events_no_update
BEFORE UPDATE ON data_plane_source_events
BEGIN
  SELECT RAISE(ABORT, 'data_plane_source_events_are_immutable');
END;

CREATE TRIGGER trg_data_plane_source_events_no_delete
BEFORE DELETE ON data_plane_source_events
BEGIN
  SELECT RAISE(ABORT, 'data_plane_source_events_are_immutable');
END;
