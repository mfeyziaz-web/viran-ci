-- VIRAN additive migration 0039: do not quarantine an accounting Lease
-- without a durable Lease-level evidence contract.
-- Inbox and Outbox event quarantine remains independent and unaffected.
-- A direct Lease transition to quarantined would disable later settlement
-- while leaving its reservation held, permanently stranding capacity.

CREATE TRIGGER trg_quota_lease_quarantine_requires_durable_evidence
BEFORE UPDATE OF reporting_state ON quota_leases
WHEN OLD.reporting_mode IN ('data_plane_stream','quota_do_final')
 AND OLD.reporting_state IN ('pending','uncertain')
 AND NEW.reporting_state = 'quarantined'
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_quarantine_requires_durable_evidence');
END;
