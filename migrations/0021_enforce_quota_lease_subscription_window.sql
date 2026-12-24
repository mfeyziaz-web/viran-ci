-- Enforce the full subscription issuance window for every quota lease.
-- A delayed Outbox projection may arrive after expiry, but its original
-- issued_at must still be within [starts_at, expires_at). The status exception
-- for an expired subscription remains limited to quota_do_final.

DROP TRIGGER IF EXISTS trg_quota_lease_v3_insert_guard;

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
       WHERE s.id=NEW.subscription_id
         AND (
           s.status='active'
           OR (
             NEW.reporting_mode='quota_do_final'
             AND s.status='expired'
             AND s.expires_at IS NOT NULL
             AND NEW.issued_at < s.expires_at
           )
         )
         AND (s.starts_at IS NULL OR NEW.issued_at >= s.starts_at)
         AND (s.expires_at IS NULL OR NEW.issued_at < s.expires_at)
         AND s.used_bytes <= s.quota_bytes-s.reserved_bytes-NEW.granted_bytes
         AND (s.expires_at IS NULL OR NEW.expires_at <= s.expires_at)
    )
  THEN RAISE(ABORT, 'quota_lease_v3_requires_complete_initial_state') END;

  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM quota_leases l
     WHERE l.subscription_id=NEW.subscription_id
       AND l.reporting_mode IS NULL
  ) THEN RAISE(ABORT, 'legacy_quota_lease_requires_reconciliation') END;
END;
