-- A DO Grant may be committed before subscription expiry while its Outbox
-- event is delivered to D1 after the subscription status has become expired.
-- Permit only this delayed projection for quota_do_final; never permit a new
-- grant whose issue/lease window begins at or after subscription expiry.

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

-- A delayed Outbox projection carries the original issue timestamp. Preserve
-- the subscription's newer operational updated_at instead of moving it back.
DROP TRIGGER IF EXISTS trg_quota_lease_v3_reserve;

CREATE TRIGGER trg_quota_lease_v3_reserve
AFTER INSERT ON quota_leases
BEGIN
  UPDATE subscriptions
     SET reserved_bytes=reserved_bytes+NEW.reservation_held_bytes,
         updated_at=MAX(updated_at, NEW.issued_at)
   WHERE id=NEW.subscription_id;
END;
