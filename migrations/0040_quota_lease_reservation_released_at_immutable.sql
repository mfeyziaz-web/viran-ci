-- VIRAN additive migration 0040: bind the reservation release timestamp
-- to the actual accounting settlement and preserve it as immutable evidence.

CREATE TRIGGER trg_quota_lease_release_timestamp_must_start_null
BEFORE INSERT ON quota_leases
WHEN NEW.reporting_mode IN ('data_plane_stream','quota_do_final')
 AND NEW.reservation_released_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_reservation_released_at_must_start_null');
END;

CREATE TRIGGER trg_quota_do_lease_release_timestamp_requires_settlement
BEFORE UPDATE OF reservation_released_at ON quota_leases
WHEN OLD.reporting_mode = 'quota_do_final'
 AND OLD.reservation_state = 'held'
 AND NEW.reservation_released_at IS NOT NULL
 AND NOT (
   NEW.reservation_state = 'released'
   AND NEW.reporting_state = 'finalized'
   AND EXISTS (
     SELECT 1
       FROM quota_grant_settlements s
      WHERE s.grant_id = OLD.id
        AND s.settled_at = NEW.reservation_released_at
   )
 )
BEGIN
  SELECT RAISE(ABORT, 'quota_do_lease_reservation_released_at_requires_settlement');
END;

CREATE TRIGGER trg_quota_lease_reservation_released_at_immutable
BEFORE UPDATE OF reservation_released_at ON quota_leases
WHEN OLD.reporting_mode IN ('data_plane_stream','quota_do_final')
 AND OLD.reservation_released_at IS NOT NULL
 AND NEW.reservation_released_at IS NOT OLD.reservation_released_at
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_reservation_released_at_is_immutable');
END;
