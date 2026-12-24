-- VIRAN additive migration 0038: a Lease can become finalized only after
-- its own accounting mode has durable final-settlement evidence.
-- This prevents direct D1 state changes from stranding a held reservation
-- while permanently disabling the Lease's reporting path.

CREATE TRIGGER trg_quota_lease_finalized_requires_settlement_evidence
BEFORE UPDATE OF reporting_state ON quota_leases
WHEN OLD.reporting_state != 'finalized'
 AND NEW.reporting_state = 'finalized'
BEGIN
  SELECT CASE WHEN OLD.reporting_mode = 'data_plane_stream'
    AND NOT EXISTS (
      SELECT 1
        FROM quota_stream_finalizations f
       WHERE f.lease_id = OLD.id
         AND f.status IN ('received','applied')
    )
    THEN RAISE(ABORT, 'stream_lease_finalization_requires_final_watermark') END;

  SELECT CASE WHEN OLD.reporting_mode = 'quota_do_final'
    AND NOT EXISTS (
      SELECT 1
        FROM quota_grant_settlements s
       WHERE s.grant_id = OLD.id
    )
    THEN RAISE(ABORT, 'quota_do_lease_finalization_requires_settlement') END;
END;
