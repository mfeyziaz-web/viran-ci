-- Enforce the agreed 10-minute reporting grace at the D1 boundary.
-- The DO model already requires reporting_cutoff_at = expires_at + 600000;
-- this trigger makes the D1 database independently enforce the same contract.
CREATE TRIGGER trg_quota_do_reporting_cutoff_exact_guard
BEFORE INSERT ON quota_leases
WHEN NEW.reporting_mode = 'quota_do_final'
BEGIN
  SELECT CASE WHEN
    NEW.reporting_cutoff_at IS NULL OR
    NEW.expires_at > 9007199254140991 OR
    NEW.reporting_cutoff_at != NEW.expires_at + 600000
  THEN RAISE(ABORT, 'quota_do_reporting_cutoff_must_be_ten_minutes') END;
END;
