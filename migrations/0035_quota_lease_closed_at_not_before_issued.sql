-- VIRAN additive migration 0035: a Lease cannot close before it was issued.
-- Closure may be recorded after expiry when late reporting is reconciled, but
-- its timestamp must never precede the Lease issuance timestamp.
CREATE TRIGGER trg_quota_lease_closed_at_not_before_issued
BEFORE UPDATE OF closed_at ON quota_leases
WHEN NEW.closed_at IS NOT NULL AND NEW.closed_at < OLD.issued_at
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_closed_at_before_issued_at');
END;
