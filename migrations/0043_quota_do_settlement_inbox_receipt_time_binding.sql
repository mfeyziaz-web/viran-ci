-- VIRAN additive migration 0043: bind DO-final settlement receipt time to the durable inbox receipt.
-- A settlement must not claim an earlier receipt time than the immutable inbox event.

DROP TRIGGER IF EXISTS trg_quota_do_settlement_insert_guard;

CREATE TRIGGER trg_quota_do_settlement_insert_guard
BEFORE INSERT ON quota_grant_settlements
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
      FROM quota_leases l
      JOIN quota_event_inbox i ON i.id = NEW.inbox_id
     WHERE l.id = NEW.grant_id
       AND l.reporting_mode = 'quota_do_final'
       AND l.reporting_state IN ('pending','uncertain')
       AND l.reservation_state = 'held'
       AND l.reservation_held_bytes >= NEW.reported_bytes
       AND l.subscription_id = NEW.subscription_id
       AND l.assignment_id = NEW.assignment_id
       AND l.worker_id = NEW.worker_id
       AND l.session_id = NEW.session_id
       AND l.source_instance_id = NEW.source_instance_id
       AND l.measurement_epoch = NEW.measurement_epoch
       AND NEW.observed_at >= l.issued_at
       AND NEW.settled_at >= l.issued_at
       AND NEW.observed_at <= NEW.settled_at
       AND NEW.settled_at <= NEW.received_at
       AND NEW.observed_at <= l.expires_at
       AND NEW.received_at <= l.reporting_cutoff_at
       AND i.event_type = 'quota.grant.settled'
       AND i.schema_version = 2
       AND i.subscription_id = NEW.subscription_id
       AND i.aggregate_id = NEW.grant_id
       AND i.status = 'received'
       AND i.payload_hash = NEW.payload_hash
       AND i.received_at = NEW.received_at
  ) THEN RAISE(ABORT, 'quota_do_settlement_identity_or_window_mismatch') END;

  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM subscriptions s
     WHERE s.id = NEW.subscription_id
       AND s.used_bytes <= s.quota_bytes - NEW.reported_bytes
       AND s.reserved_bytes >= (
         SELECT reservation_held_bytes FROM quota_leases WHERE id = NEW.grant_id
       )
  ) THEN RAISE(ABORT, 'quota_do_settlement_subscription_quota_or_reservation_invalid') END;
END;
