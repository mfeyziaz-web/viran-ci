-- VIRAN additive migration 0034: a closure timestamp cannot be attached to an open Lease.
-- Terminal transitions may set closed_at in the same update; an active Lease
-- must remain open until its status is moved to a terminal state.
CREATE TRIGGER trg_quota_lease_close_timestamp_requires_closed_state
BEFORE UPDATE OF closed_at ON quota_leases
WHEN OLD.closed_at IS NULL
 AND NEW.closed_at IS NOT NULL
 AND NEW.status = 'active'
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_close_timestamp_requires_closed_state');
END;
