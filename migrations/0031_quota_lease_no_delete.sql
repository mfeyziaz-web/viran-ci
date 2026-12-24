-- VIRAN additive migration 0031: preserve quota Lease audit and reservation records.
-- A Lease deletion must never bypass reservation accounting or erase its history.

CREATE TRIGGER trg_quota_lease_no_delete
BEFORE DELETE ON quota_leases
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_is_immutable');
END;
