-- VIRAN additive migration 0033: preserve the first accepted Lease closure time.
-- A Lease may transition from open to closed through its guarded lifecycle,
-- but its recorded closure timestamp must never be rewritten or cleared later.
CREATE TRIGGER trg_quota_lease_closed_at_immutable
BEFORE UPDATE OF closed_at ON quota_leases
WHEN OLD.closed_at IS NOT NULL AND NEW.closed_at IS NOT OLD.closed_at
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_closed_at_is_immutable');
END;
