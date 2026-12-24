-- VIRAN additive migration 0032: freeze the issued quota grant identity.
-- Operational status, reporting state and settlement counters remain mutable only
-- through their existing guarded lifecycle transitions.
CREATE TRIGGER trg_quota_lease_grant_identity_immutable
BEFORE UPDATE ON quota_leases
WHEN OLD.reporting_mode IN ('data_plane_stream','quota_do_final')
 AND (
   NEW.id IS NOT OLD.id OR
   NEW.subscription_id IS NOT OLD.subscription_id OR
   NEW.assignment_id IS NOT OLD.assignment_id OR
   NEW.worker_id IS NOT OLD.worker_id OR
   NEW.granted_bytes IS NOT OLD.granted_bytes OR
   NEW.idempotency_key IS NOT OLD.idempotency_key OR
   NEW.issued_at IS NOT OLD.issued_at OR
   NEW.expires_at IS NOT OLD.expires_at
 )
BEGIN
  SELECT RAISE(ABORT, 'quota_lease_grant_identity_is_immutable');
END;
