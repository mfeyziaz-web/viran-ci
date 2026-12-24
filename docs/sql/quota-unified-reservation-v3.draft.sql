-- VIRAN unified quota reservation v3 draft.
-- DRAFT ONLY: apply after migrations 0001..0008 and quota-do-final-settlement-v2.draft.sql.
-- Not a production migration. Does not resolve legacy lease reconciliation or
-- migration 0004 suspend/reactivation guards; deployment remains blocked.
-- Timestamps are UTC Unix milliseconds. Cryptographic Watermark verification
-- must happen in the trusted service before inserting a finalization row.

-- Replace the v2 DO-only insert policy with explicit ownership for both modes.
DROP TRIGGER IF EXISTS trg_quota_lease_v2_mode_guard;
DROP TRIGGER IF EXISTS trg_quota_lease_v2_insert_guard;
DROP TRIGGER IF EXISTS trg_quota_do_lease_reserve;

CREATE TRIGGER trg_quota_lease_v3_mode_guard
BEFORE INSERT ON quota_leases
WHEN NEW.reporting_mode IS NULL OR NEW.reporting_mode NOT IN ('data_plane_stream','quota_do_final')
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_requires_explicit_reporting_mode');
END;

CREATE TRIGGER trg_quota_lease_v3_insert_guard
BEFORE INSERT ON quota_leases
BEGIN
  SELECT CASE WHEN
    NEW.session_id IS NULL OR length(NEW.session_id)=0 OR
    NEW.source_instance_id IS NULL OR length(NEW.source_instance_id)=0 OR
    NEW.measurement_epoch IS NULL OR length(NEW.measurement_epoch)=0 OR
    NEW.reporting_cutoff_at IS NULL OR NEW.reporting_cutoff_at < NEW.expires_at OR
    NEW.consumed_reported_bytes != 0 OR
    NEW.reporting_state != 'pending' OR
    NEW.reservation_state != 'held' OR
    NEW.reservation_held_bytes != NEW.granted_bytes OR
    NEW.remaining_bytes != NEW.granted_bytes OR NEW.status != 'active' OR
    NOT EXISTS (
      SELECT 1 FROM subscriptions s
       WHERE s.id=NEW.subscription_id AND s.status='active'
         AND s.used_bytes <= s.quota_bytes-s.reserved_bytes-NEW.granted_bytes
         AND (s.expires_at IS NULL OR NEW.expires_at <= s.expires_at)
    )
  THEN RAISE(ABORT, 'quota_lease_v3_requires_complete_initial_state') END;

  -- Never guess old reservations from remaining_bytes. A subscription with
  -- unresolved legacy leases is not eligible for automatic v3 allocation.
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM quota_leases l
     WHERE l.subscription_id=NEW.subscription_id
       AND l.reporting_mode IS NULL
  ) THEN RAISE(ABORT, 'legacy_quota_lease_requires_reconciliation') END;
END;

CREATE TRIGGER trg_quota_lease_v3_reserve
AFTER INSERT ON quota_leases
BEGIN
  UPDATE subscriptions
     SET reserved_bytes=reserved_bytes+NEW.reservation_held_bytes,
         updated_at=NEW.issued_at
   WHERE id=NEW.subscription_id;
END;

ALTER TABLE usage_batches ADD COLUMN accounting_applied INTEGER NOT NULL DEFAULT 0
  CHECK (accounting_applied IN (0,1));

-- A stream batch must belong to its immutable stream identity and be observed
-- while access was valid, even if it is received during the reporting grace.
CREATE TRIGGER trg_usage_batch_requires_v3_stream_lease
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status='received' AND NEW.integrity_status='validated'
 AND NOT EXISTS (SELECT 1 FROM quota_leases l WHERE l.id=NEW.lease_id AND l.reporting_mode='data_plane_stream')
BEGIN
  SELECT RAISE(ABORT, 'usage_batch_requires_v3_stream_lease');
END;

CREATE TRIGGER trg_usage_batch_stream_identity_guard
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status='received' AND NEW.integrity_status='validated'
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM quota_leases l
     WHERE l.id=NEW.lease_id
       AND l.reporting_mode='data_plane_stream'
       AND l.reporting_state IN ('pending','uncertain')
       AND l.reservation_state='held'
       AND l.reservation_held_bytes >= NEW.billable_bytes
       AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.id=l.subscription_id
                    AND s.reserved_bytes >= NEW.billable_bytes
                    AND s.used_bytes+s.reserved_bytes <= s.quota_bytes)
       AND l.subscription_id=NEW.subscription_id
       AND l.assignment_id=NEW.assignment_id
       AND l.worker_id=NEW.worker_id
       AND l.source_instance_id=NEW.source_instance_id
       AND l.measurement_epoch=NEW.measurement_epoch
       AND NEW.observed_at >= l.issued_at
       AND NEW.observed_at <= COALESCE(l.closed_at,l.expires_at)
       AND NEW.received_at <= l.reporting_cutoff_at
       AND NEW.billable_bytes <= l.granted_bytes-l.consumed_reported_bytes
  ) THEN RAISE(ABORT, 'stream_usage_identity_window_or_reservation_invalid') END;
END;

DROP TRIGGER IF EXISTS trg_usage_batch_state_guard;
CREATE TRIGGER trg_usage_batch_state_guard
BEFORE UPDATE ON usage_batches
WHEN NOT (
  (OLD.integrity_status='received'
   AND NEW.integrity_status IN ('validated','rejected','quarantined')
   AND OLD.accounting_applied=0 AND NEW.accounting_applied=0
   AND NEW.id IS OLD.id AND NEW.batch_id IS OLD.batch_id
   AND NEW.subscription_id IS OLD.subscription_id
   AND NEW.assignment_id IS OLD.assignment_id AND NEW.worker_id IS OLD.worker_id
   AND NEW.lease_id IS OLD.lease_id AND NEW.sequence_number IS OLD.sequence_number
   AND NEW.bytes_up IS OLD.bytes_up AND NEW.bytes_down IS OLD.bytes_down
   AND NEW.billable_bytes IS OLD.billable_bytes
   AND NEW.observed_at IS OLD.observed_at AND NEW.received_at IS OLD.received_at
   AND NEW.idempotency_key IS OLD.idempotency_key
   AND NEW.payload_hash IS OLD.payload_hash
   AND NEW.source_instance_id IS OLD.source_instance_id
   AND NEW.measurement_epoch IS OLD.measurement_epoch)
  OR
  (OLD.integrity_status='validated' AND NEW.integrity_status='validated'
   AND OLD.accounting_applied=0 AND NEW.accounting_applied=1
   AND NEW.id IS OLD.id AND NEW.batch_id IS OLD.batch_id
   AND NEW.subscription_id IS OLD.subscription_id
   AND NEW.assignment_id IS OLD.assignment_id AND NEW.worker_id IS OLD.worker_id
   AND NEW.lease_id IS OLD.lease_id AND NEW.sequence_number IS OLD.sequence_number
   AND NEW.bytes_up IS OLD.bytes_up AND NEW.bytes_down IS OLD.bytes_down
   AND NEW.billable_bytes IS OLD.billable_bytes
   AND NEW.observed_at IS OLD.observed_at AND NEW.received_at IS OLD.received_at
   AND NEW.idempotency_key IS OLD.idempotency_key
   AND NEW.payload_hash IS OLD.payload_hash
   AND NEW.source_instance_id IS OLD.source_instance_id
   AND NEW.measurement_epoch IS OLD.measurement_epoch)
)
BEGIN
  SELECT RAISE(ABORT, 'usage_batch_state_or_accounting_identity_is_immutable');
END;

-- Stream Lease accounting fields can change only as the result of one
-- validated, not-yet-accounted batch or its one accepted Final Watermark.
CREATE TRIGGER trg_quota_stream_lease_update_guard
BEFORE UPDATE ON quota_leases
WHEN OLD.reporting_mode='data_plane_stream'
BEGIN
  SELECT CASE WHEN NEW.reporting_mode IS NOT OLD.reporting_mode
    OR NEW.session_id IS NOT OLD.session_id
    OR NEW.source_instance_id IS NOT OLD.source_instance_id
    OR NEW.measurement_epoch IS NOT OLD.measurement_epoch
    OR NEW.reporting_cutoff_at IS NOT OLD.reporting_cutoff_at
  THEN RAISE(ABORT, 'stream_lease_identity_is_immutable') END;

  SELECT CASE WHEN NEW.reporting_state!=OLD.reporting_state AND NOT (
    (OLD.reporting_state='pending' AND NEW.reporting_state IN ('uncertain','finalized','quarantined')) OR
    (OLD.reporting_state='uncertain' AND NEW.reporting_state IN ('finalized','quarantined'))
  ) THEN RAISE(ABORT, 'invalid_stream_reporting_state_transition') END;

  SELECT CASE WHEN (
    NEW.consumed_reported_bytes!=OLD.consumed_reported_bytes OR
    NEW.remaining_bytes!=OLD.remaining_bytes OR
    NEW.reservation_held_bytes!=OLD.reservation_held_bytes OR
    NEW.reservation_state!=OLD.reservation_state OR
    NEW.reservation_released_at IS NOT OLD.reservation_released_at
  ) AND NOT EXISTS (
    SELECT 1 FROM usage_batches b
     WHERE b.lease_id=OLD.id AND b.integrity_status='validated'
       AND b.accounting_applied=0
       AND NEW.consumed_reported_bytes=OLD.consumed_reported_bytes+b.billable_bytes
       AND NEW.remaining_bytes=OLD.remaining_bytes-b.billable_bytes
       AND NEW.reservation_held_bytes=OLD.reservation_held_bytes-b.billable_bytes
       AND NEW.reservation_state=OLD.reservation_state
       AND NEW.reporting_state=OLD.reporting_state
       AND NEW.reservation_released_at IS OLD.reservation_released_at
       AND NEW.status=CASE
         WHEN OLD.status='active' AND OLD.remaining_bytes=b.billable_bytes THEN 'exhausted'
         ELSE OLD.status END
  ) AND NOT EXISTS (
    SELECT 1 FROM quota_stream_finalizations f
     WHERE f.lease_id=OLD.id AND f.status='received'
       AND NEW.consumed_reported_bytes=OLD.consumed_reported_bytes
       AND NEW.remaining_bytes=0
       AND NEW.reservation_held_bytes=0
       AND NEW.reservation_state='released'
       AND NEW.reporting_state='finalized'
       AND NEW.reservation_released_at=f.received_at
       AND NEW.status=OLD.status
  ) THEN RAISE(ABORT, 'stream_lease_accounting_requires_batch_or_final_watermark') END;

  SELECT CASE WHEN NEW.status!=OLD.status AND NOT (
    (OLD.status='active' AND NEW.status IN ('expired','revoked')) OR
    (OLD.status='active' AND NEW.status='exhausted' AND EXISTS (
      SELECT 1 FROM usage_batches b WHERE b.lease_id=OLD.id
       AND b.integrity_status='validated' AND b.accounting_applied=0
       AND OLD.remaining_bytes=b.billable_bytes
    ))
  ) THEN RAISE(ABORT, 'invalid_stream_lease_operational_transition') END;
END;

-- Replace the unsafe legacy trigger: convert this Lease's held bytes into
-- consumed bytes, but never zero other Lease reservations or revoke other Leases.
DROP TRIGGER IF EXISTS trg_usage_batch_validation_apply;
CREATE TRIGGER trg_usage_batch_validation_apply
AFTER UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status='received' AND NEW.integrity_status='validated'
BEGIN
  UPDATE subscriptions
     SET used_bytes=used_bytes+NEW.billable_bytes,
         reserved_bytes=reserved_bytes-NEW.billable_bytes,
         status=CASE
           WHEN used_bytes+NEW.billable_bytes >= quota_bytes
             AND status IN ('active','suspended') THEN 'exhausted'
           ELSE status END,
         ended_at=CASE
           WHEN used_bytes+NEW.billable_bytes >= quota_bytes
             AND status IN ('active','suspended') THEN NEW.received_at
           ELSE ended_at END,
         updated_at=NEW.received_at
   WHERE id=NEW.subscription_id
     AND (SELECT reporting_mode FROM quota_leases WHERE id=NEW.lease_id)
         ='data_plane_stream';

  UPDATE quota_leases
     SET consumed_reported_bytes=consumed_reported_bytes+NEW.billable_bytes,
         remaining_bytes=remaining_bytes-NEW.billable_bytes,
         reservation_held_bytes=reservation_held_bytes-NEW.billable_bytes,
         status=CASE
           WHEN status='active' AND remaining_bytes=NEW.billable_bytes THEN 'exhausted'
           ELSE status END,
         closed_at=CASE
           WHEN status='active' AND remaining_bytes=NEW.billable_bytes THEN NEW.received_at
           ELSE closed_at END
   WHERE id=NEW.lease_id
     AND reporting_mode='data_plane_stream';

  UPDATE usage_batches
     SET accounting_applied=1
   WHERE id=NEW.id AND accounting_applied=0;

  -- Preserve the existing v2 DO-final accounting path: DO batches are rejected
  -- by trg_usage_batch_rejects_do_final_lease and are never applied here.
END;

CREATE TABLE quota_stream_finalizations (
  id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL UNIQUE REFERENCES quota_leases(id) ON DELETE RESTRICT,
  subscription_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source_instance_id TEXT NOT NULL,
  measurement_epoch TEXT NOT NULL,
  final_sequence_number INTEGER NOT NULL CHECK (final_sequence_number >= -1),
  final_bytes_up INTEGER NOT NULL CHECK (final_bytes_up >= 0 AND final_bytes_up <= 9007199254740991),
  final_bytes_down INTEGER NOT NULL CHECK (final_bytes_down >= 0 AND final_bytes_down <= 9007199254740991),
  final_reported_bytes INTEGER NOT NULL CHECK (final_reported_bytes >= 0 AND final_reported_bytes <= 9007199254740991),
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  signature_key_version INTEGER NOT NULL CHECK (signature_key_version > 0),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','applied','quarantined')),
  processed_at INTEGER,
  rejection_code TEXT,
  CHECK (final_reported_bytes=final_bytes_up+final_bytes_down),
  CHECK (
    (status='received' AND processed_at IS NULL AND rejection_code IS NULL) OR
    (status='applied' AND processed_at IS NOT NULL AND rejection_code IS NULL) OR
    (status='quarantined' AND processed_at IS NOT NULL AND rejection_code IS NOT NULL)
  ),
  FOREIGN KEY(lease_id,subscription_id,assignment_id)
    REFERENCES quota_leases(id,subscription_id,assignment_id) ON DELETE RESTRICT,
  FOREIGN KEY(assignment_id,subscription_id,worker_id)
    REFERENCES worker_assignments(id,subscription_id,worker_id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER trg_quota_stream_finalization_insert_guard
BEFORE INSERT ON quota_stream_finalizations
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM quota_leases l
     WHERE l.id=NEW.lease_id
       AND l.reporting_mode='data_plane_stream'
       AND l.reporting_state IN ('pending','uncertain')
       AND l.reservation_state='held'
       AND l.subscription_id=NEW.subscription_id
       AND l.assignment_id=NEW.assignment_id
       AND l.worker_id=NEW.worker_id
       AND l.session_id=NEW.session_id
       AND l.source_instance_id=NEW.source_instance_id
       AND l.measurement_epoch=NEW.measurement_epoch
       AND NEW.observed_at >= l.issued_at
       AND NEW.observed_at <= COALESCE(l.closed_at,l.expires_at)
       AND NEW.received_at <= l.reporting_cutoff_at
       AND NEW.final_reported_bytes=l.consumed_reported_bytes
       AND NOT EXISTS (SELECT 1 FROM usage_batches pending
         WHERE pending.lease_id=l.id
           AND pending.integrity_status IN ('received','quarantined'))
       AND NEW.final_bytes_up=COALESCE((
         SELECT SUM(b.bytes_up) FROM usage_batches b
          WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1
       ),0)
       AND NEW.final_bytes_down=COALESCE((
         SELECT SUM(b.bytes_down) FROM usage_batches b
          WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1
       ),0)
       AND (
         (NEW.final_sequence_number=-1 AND NOT EXISTS (
           SELECT 1 FROM usage_batches b WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1
         ))
         OR
         (NEW.final_sequence_number>=0
          AND (SELECT COUNT(*) FROM usage_batches b
                WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1)
              = NEW.final_sequence_number+1
          AND (SELECT MIN(sequence_number) FROM usage_batches b
                WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1)=0
          AND (SELECT MAX(sequence_number) FROM usage_batches b
                WHERE b.lease_id=l.id AND b.integrity_status='validated' AND b.accounting_applied=1)
              = NEW.final_sequence_number)
       )
  ) THEN RAISE(ABORT, 'stream_final_watermark_incomplete_or_mismatched') END;
END;

CREATE TRIGGER trg_quota_stream_finalization_apply
AFTER INSERT ON quota_stream_finalizations
BEGIN
  INSERT INTO quota_reservation_releases(
    id,lease_id,subscription_id,released_bytes,reason,source_event_key,released_at
  )
  SELECT 'stream-release:'||NEW.lease_id,l.id,l.subscription_id,
         l.reservation_held_bytes,'stream_final_watermark',
         'stream-final:'||NEW.lease_id,NEW.received_at
    FROM quota_leases l
   WHERE l.id=NEW.lease_id AND l.reservation_held_bytes>0;

  UPDATE subscriptions
     SET reserved_bytes=reserved_bytes-(
       SELECT reservation_held_bytes FROM quota_leases WHERE id=NEW.lease_id
     ),
         updated_at=NEW.received_at
   WHERE id=NEW.subscription_id;

  UPDATE quota_leases
     SET remaining_bytes=0,
         reporting_state='finalized',
         reservation_state='released',
         reservation_held_bytes=0,
         reservation_released_at=NEW.received_at
   WHERE id=NEW.lease_id;

  UPDATE quota_stream_finalizations
     SET status='applied',processed_at=NEW.received_at
   WHERE id=NEW.id AND status='received';
END;

CREATE TRIGGER trg_quota_stream_finalization_immutable
BEFORE UPDATE ON quota_stream_finalizations
WHEN NEW.id IS NOT OLD.id OR NEW.lease_id IS NOT OLD.lease_id
  OR NEW.subscription_id IS NOT OLD.subscription_id
  OR NEW.assignment_id IS NOT OLD.assignment_id
  OR NEW.worker_id IS NOT OLD.worker_id
  OR NEW.session_id IS NOT OLD.session_id
  OR NEW.source_instance_id IS NOT OLD.source_instance_id
  OR NEW.measurement_epoch IS NOT OLD.measurement_epoch
  OR NEW.final_sequence_number IS NOT OLD.final_sequence_number
  OR NEW.final_bytes_up IS NOT OLD.final_bytes_up
  OR NEW.final_bytes_down IS NOT OLD.final_bytes_down
  OR NEW.final_reported_bytes IS NOT OLD.final_reported_bytes
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.received_at IS NOT OLD.received_at
  OR NEW.payload_hash IS NOT OLD.payload_hash
  OR NEW.signature_key_version IS NOT OLD.signature_key_version
  OR OLD.status!='received'
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_finalization_is_immutable');
END;

CREATE TRIGGER trg_quota_stream_finalization_no_delete
BEFORE DELETE ON quota_stream_finalizations
BEGIN
  SELECT RAISE(ABORT, 'quota_stream_finalization_is_immutable');
END;

-- Known blockers retained deliberately:
-- 1) Suspend and Reactivation guards are replaced below to preserve and
--    reconcile reservation_held_bytes across terminal operational Lease states.
-- 2) legacy leases are not backfilled. They block new v3 grants for that
--    subscription until a separately audited reconciliation is implemented.
-- 3) cryptographic Watermark verification, quarantine workflow, and service
--    transaction orchestration are outside SQL and are not implemented here.
-- 4) The DO final-settlement path remains covered by the preceding v2 draft.


-- Replace migration 0004's reservation assumptions. Suspension closes service
-- access but preserves every unresolved v3 reservation. Reactivation reconciles
-- against held reservation bytes, never remaining_bytes or active Lease status.
DROP TRIGGER IF EXISTS trg_subscription_suspend_requires_safe_shutdown;
CREATE TRIGGER trg_subscription_suspend_requires_safe_shutdown
BEFORE UPDATE OF status ON subscriptions
WHEN OLD.status = 'active' AND NEW.status = 'suspended'
BEGIN
    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM worker_assignments a
        WHERE a.subscription_id = NEW.id
          AND a.status IN ('provisioning','active','draining')
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_no_live_assignment') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM quota_leases l
        WHERE l.subscription_id = NEW.id AND l.status = 'active'
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_closed_leases') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM subscription_credentials c
        WHERE c.subscription_id = NEW.id AND c.status = 'active'
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_revoked_credentials') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM capacity_reservations r
        JOIN worker_assignments a ON a.id = r.assignment_id
        WHERE a.subscription_id = NEW.id
          AND r.status IN ('pending','committed')
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_released_capacity') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM quota_leases l
         WHERE l.subscription_id = NEW.id
           AND (l.reporting_mode IS NULL OR l.reservation_state = 'not_applicable')
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_legacy_lease_reconciliation') END;

    SELECT CASE WHEN NEW.reserved_bytes != (
        SELECT COALESCE(SUM(l.reservation_held_bytes),0)
          FROM quota_leases l
         WHERE l.subscription_id = NEW.id AND l.reservation_state = 'held'
    ) THEN RAISE(ABORT, 'subscription_suspend_reserved_bytes_mismatch') END;

    SELECT CASE WHEN
        OLD.quota_bytes IS NOT NEW.quota_bytes OR
        OLD.used_bytes IS NOT NEW.used_bytes OR
        NEW.reserved_bytes IS NOT OLD.reserved_bytes OR
        OLD.starts_at IS NOT NEW.starts_at OR
        OLD.expires_at IS NOT NEW.expires_at OR
        OLD.activated_at IS NOT NEW.activated_at OR
        OLD.ended_at IS NOT NEW.ended_at
    THEN RAISE(ABORT, 'subscription_suspend_must_preserve_entitlements') END;

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM audit_logs a
        WHERE a.target_type = 'subscription'
          AND a.target_id = NEW.id
          AND a.action = 'subscriptions.suspend'
          AND a.actor_user_id IS NOT NULL
          AND length(trim(COALESCE(a.reason,''))) > 0
          AND a.created_at = NEW.updated_at
          AND EXISTS (
              SELECT 1
              FROM users u
              JOIN user_roles ur ON ur.user_id = u.id
              JOIN role_permissions rp ON rp.role_id = ur.role_id
              JOIN permissions p ON p.id = rp.permission_id
              WHERE u.id = a.actor_user_id
                AND u.status = 'active'
                AND ur.assigned_at <= NEW.updated_at
                AND ur.revoked_at IS NULL
                AND (ur.expires_at IS NULL OR ur.expires_at > NEW.updated_at)
                AND p.code = 'subscriptions.operations.transition'
          )
    ) THEN RAISE(ABORT, 'subscription_suspension_requires_reasoned_audit') END;
END;

-- Reactivation is allowed only after a new, healthy service path exists:
-- active assignment + healthy Worker + active quota lease + active credential
-- + committed capacity reservation with every item accounted under its pool mode.

DROP TRIGGER IF EXISTS trg_subscription_reactivation_requires_ready_service;
CREATE TRIGGER trg_subscription_reactivation_requires_ready_service
BEFORE UPDATE OF status ON subscriptions
WHEN OLD.status = 'suspended' AND NEW.status = 'active'
BEGIN
    SELECT CASE WHEN
        OLD.quota_bytes IS NOT NEW.quota_bytes OR
        OLD.used_bytes IS NOT NEW.used_bytes OR
        OLD.starts_at IS NOT NEW.starts_at OR
        OLD.expires_at IS NOT NEW.expires_at OR
        OLD.activated_at IS NOT NEW.activated_at OR
        OLD.ended_at IS NOT NEW.ended_at
    THEN RAISE(ABORT, 'subscription_reactivation_must_preserve_entitlements') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM quota_leases l
         WHERE l.subscription_id = NEW.id
           AND (l.reporting_mode IS NULL OR l.reservation_state = 'not_applicable')
    ) THEN RAISE(ABORT, 'subscription_reactivation_requires_legacy_lease_reconciliation') END;

    SELECT CASE WHEN NEW.reserved_bytes != (
        SELECT COALESCE(SUM(l.reservation_held_bytes),0)
          FROM quota_leases l
         WHERE l.subscription_id = NEW.id AND l.reservation_state = 'held'
    ) THEN RAISE(ABORT, 'subscription_reactivation_reserved_bytes_mismatch') END;

    SELECT CASE WHEN NEW.expires_at IS NOT NULL AND NEW.expires_at <= NEW.updated_at
        THEN RAISE(ABORT, 'subscription_reactivation_after_expiry') END;

    SELECT CASE WHEN NEW.used_bytes + NEW.reserved_bytes >= NEW.quota_bytes
        THEN RAISE(ABORT, 'subscription_reactivation_without_remaining_quota') END;

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
        FROM worker_assignments a
        JOIN workers w ON w.id = a.worker_id AND w.account_id = a.account_id
        JOIN quota_leases l ON l.assignment_id = a.id
                           AND l.subscription_id = a.subscription_id
        JOIN capacity_reservations r ON r.assignment_id = a.id
                                    AND r.subscription_id = a.subscription_id
        JOIN subscription_credentials c ON c.subscription_id = a.subscription_id
        WHERE a.subscription_id = NEW.id
          AND a.status = 'active'
          AND w.status = 'active'
          AND l.status = 'active'
          AND l.remaining_bytes > 0
          AND l.reservation_state = 'held'
          AND l.reservation_held_bytes > 0
          AND l.reporting_mode IN ('data_plane_stream','quota_do_final')
          AND l.expires_at > NEW.updated_at
          AND c.status = 'active'
          AND r.status = 'committed'
          AND EXISTS (
              SELECT 1
              FROM capacity_reservation_items i
              JOIN capacity_pools p ON p.id = i.capacity_pool_id
              WHERE i.reservation_id = r.id
                AND (
                    (p.accounting_mode = 'measured'
                     AND i.reserved_remaining_amount > 0
                     AND i.committed_remaining_amount = 0)
                    OR
                    (p.accounting_mode = 'commitment'
                     AND i.committed_remaining_amount > 0
                     AND i.reserved_remaining_amount = 0)
                )
          )
          AND NOT EXISTS (
              SELECT 1
              FROM capacity_reservation_items i
              JOIN capacity_pools p ON p.id = i.capacity_pool_id
              WHERE i.reservation_id = r.id
                AND NOT (
                    (p.accounting_mode = 'measured'
                     AND i.reserved_remaining_amount > 0
                     AND i.committed_remaining_amount = 0)
                    OR
                    (p.accounting_mode = 'commitment'
                     AND i.committed_remaining_amount > 0
                     AND i.reserved_remaining_amount = 0)
                )
          )
    ) THEN RAISE(ABORT, 'subscription_reactivation_requires_healthy_worker_lease_credential_and_capacity') END;

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM audit_logs a
        WHERE a.target_type = 'subscription'
          AND a.target_id = NEW.id
          AND a.action = 'subscriptions.reactivate'
          AND a.actor_user_id IS NOT NULL
          AND length(trim(COALESCE(a.reason,''))) > 0
          AND a.created_at = NEW.updated_at
          AND EXISTS (
              SELECT 1
              FROM users u
              JOIN user_roles ur ON ur.user_id = u.id
              JOIN role_permissions rp ON rp.role_id = ur.role_id
              JOIN permissions p ON p.id = rp.permission_id
              WHERE u.id = a.actor_user_id
                AND u.status = 'active'
                AND ur.assigned_at <= NEW.updated_at
                AND ur.revoked_at IS NULL
                AND (ur.expires_at IS NULL OR ur.expires_at > NEW.updated_at)
                AND p.code = 'subscriptions.operations.transition'
          )
    ) THEN RAISE(ABORT, 'subscription_reactivation_requires_reasoned_audit') END;
END;
