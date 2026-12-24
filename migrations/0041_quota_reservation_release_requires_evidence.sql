-- VIRAN additive migration 0041: reservation-release ledger rows must be
-- created only by their matching durable settlement/final-watermark evidence.
-- Expiry and operator-reconciliation reasons remain blocked until their own
-- durable evidence and audited transition paths are implemented.

CREATE TRIGGER trg_quota_reservation_release_requires_durable_evidence
BEFORE INSERT ON quota_reservation_releases
WHEN NOT (
  NEW.reason = 'quota_do_settlement_unused'
  AND EXISTS (
    SELECT 1
      FROM quota_leases l
      JOIN quota_grant_settlements s ON s.grant_id = l.id
     WHERE l.id = NEW.lease_id
       AND l.reporting_mode = 'quota_do_final'
       AND l.reservation_state = 'held'
       AND l.reservation_held_bytes > s.reported_bytes
       AND NEW.subscription_id = l.subscription_id
       AND NEW.released_bytes = l.reservation_held_bytes - s.reported_bytes
       AND NEW.id = 'release:' || l.id
       AND NEW.source_event_key = 'quota-do-settled:' || l.id
       AND NEW.released_at = s.settled_at
  )
  OR
  NEW.reason = 'stream_final_watermark'
  AND EXISTS (
    SELECT 1
      FROM quota_leases l
      JOIN quota_stream_finalizations f ON f.lease_id = l.id
     WHERE l.id = NEW.lease_id
       AND l.reporting_mode = 'data_plane_stream'
       AND l.reservation_state = 'held'
       AND l.reservation_held_bytes > 0
       AND f.status = 'received'
       AND NEW.subscription_id = l.subscription_id
       AND NEW.released_bytes = l.reservation_held_bytes
       AND NEW.id = 'stream-release:' || l.id
       AND NEW.source_event_key = 'stream-final:' || l.id
       AND NEW.released_at = f.received_at
  )
)
BEGIN
  SELECT RAISE(ABORT, 'quota_reservation_release_requires_matching_durable_evidence');
END;
