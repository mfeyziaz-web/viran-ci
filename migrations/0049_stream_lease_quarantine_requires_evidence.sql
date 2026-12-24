-- VIRAN additive migration 0049: a Stream Lease cannot be moved directly
-- into quarantine until a durable quarantine-evidence workflow exists.
-- Keep unresolved reservations held and fail closed.

CREATE TRIGGER trg_quota_stream_lease_quarantine_requires_evidence
BEFORE UPDATE OF reporting_state ON quota_leases
WHEN OLD.reporting_mode = 'data_plane_stream'
 AND OLD.reporting_state IN ('pending','uncertain')
 AND NEW.reporting_state = 'quarantined'
BEGIN
  SELECT RAISE(ABORT, 'stream_lease_quarantine_requires_durable_evidence');
END;
