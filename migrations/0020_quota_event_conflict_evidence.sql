-- Extend the conflict evidence table introduced in migration 0009.
-- Keep legacy rows readable; new dispatcher conflicts must carry the incoming
-- event type and the subscription resolved from the deterministic ledger key.

ALTER TABLE quota_event_conflicts
  ADD COLUMN conflicting_event_type TEXT
  CHECK (
    conflicting_event_type IS NULL OR
    length(conflicting_event_type) BETWEEN 1 AND 128
  );

ALTER TABLE quota_event_conflicts
  ADD COLUMN conflicting_subscription_id TEXT
  REFERENCES subscriptions(id) ON DELETE RESTRICT;

CREATE TRIGGER trg_quota_event_conflicts_new_identity_guard
BEFORE INSERT ON quota_event_conflicts
WHEN NEW.conflicting_event_type IS NULL
  OR NEW.conflicting_subscription_id IS NULL
  OR NEW.conflicting_idempotency_key !=
     'quota-ledger:' || NEW.ledger_id || ':event:' || NEW.event_id
  OR NOT EXISTS (
    SELECT 1 FROM quota_ledger_registry r
     WHERE r.ledger_key = NEW.ledger_id
       AND r.subscription_id = NEW.conflicting_subscription_id
  )
  OR (
    NEW.original_inbox_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM quota_event_inbox i
       WHERE i.id = NEW.original_inbox_id
         AND i.ledger_id = NEW.ledger_id
         AND i.event_id = NEW.event_id
         AND i.payload_hash = NEW.original_payload_hash
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'quota_event_conflict_identity_mismatch');
END;
