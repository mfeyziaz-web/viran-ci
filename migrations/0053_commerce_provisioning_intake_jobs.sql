-- VIRAN additive migration 0053: durable commerce provisioning intake jobs.
-- This migration only adds D1 domain state. It creates no Cloudflare resources
-- and does not activate a scheduler, webhook, or production binding.

CREATE TABLE commerce_provisioning_jobs (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    order_item_id TEXT NOT NULL UNIQUE REFERENCES order_items(id) ON DELETE RESTRICT,
    subscription_id TEXT NOT NULL UNIQUE REFERENCES subscriptions(id) ON DELETE RESTRICT,
    outbox_event_id TEXT NOT NULL REFERENCES outbox_events(id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued','processing','retry','completed','dead')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    available_at INTEGER NOT NULL,
    locked_until INTEGER,
    lock_token TEXT,
    claimed_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    last_error_code TEXT,
    CHECK (
      (status = 'processing' AND locked_until IS NOT NULL
       AND lock_token IS NOT NULL AND claimed_at IS NOT NULL)
      OR (status != 'processing' AND locked_until IS NULL AND lock_token IS NULL)
    ),
    CHECK ((status = 'completed' AND completed_at IS NOT NULL)
       OR (status != 'completed' AND completed_at IS NULL))
) STRICT;

CREATE INDEX idx_commerce_provisioning_jobs_ready
    ON commerce_provisioning_jobs(status, available_at, locked_until);
CREATE INDEX idx_commerce_provisioning_jobs_order
    ON commerce_provisioning_jobs(order_id, created_at);
CREATE INDEX idx_commerce_provisioning_jobs_event
    ON commerce_provisioning_jobs(outbox_event_id);

CREATE TRIGGER trg_commerce_provisioning_job_claim_guard
BEFORE UPDATE ON commerce_provisioning_jobs
WHEN NEW.status = 'processing' AND OLD.status != 'processing'
 AND (NOT (OLD.status IN ('queued','retry') AND OLD.available_at <= NEW.claimed_at)
      OR NEW.attempt_count != OLD.attempt_count + 1)
BEGIN
  SELECT RAISE(ABORT, 'commerce_provisioning_job_not_claimable');
END;

CREATE TRIGGER trg_commerce_provisioning_job_reclaim_guard
BEFORE UPDATE ON commerce_provisioning_jobs
WHEN NEW.status = 'processing' AND OLD.status = 'processing'
 AND (OLD.locked_until IS NULL OR OLD.locked_until > NEW.claimed_at
      OR NEW.lock_token = OLD.lock_token
      OR NEW.attempt_count != OLD.attempt_count + 1)
BEGIN
  SELECT RAISE(ABORT, 'commerce_provisioning_job_lease_not_expired_or_token_not_rotated');
END;

CREATE TRIGGER trg_commerce_provisioning_job_transition_guard
BEFORE UPDATE OF status ON commerce_provisioning_jobs
WHEN OLD.status != NEW.status
 AND NOT (
   (OLD.status IN ('queued','retry') AND NEW.status = 'processing')
   OR (OLD.status = 'processing' AND NEW.status IN ('retry','completed','dead'))
 )
BEGIN
  SELECT RAISE(ABORT, 'invalid_commerce_provisioning_job_transition');
END;

CREATE TRIGGER trg_commerce_provisioning_job_identity_immutable
BEFORE UPDATE ON commerce_provisioning_jobs
WHEN NEW.id != OLD.id OR NEW.order_id != OLD.order_id
 OR NEW.order_item_id != OLD.order_item_id
 OR NEW.subscription_id != OLD.subscription_id
 OR NEW.outbox_event_id != OLD.outbox_event_id
 OR NEW.idempotency_key != OLD.idempotency_key
 OR NEW.created_at != OLD.created_at
 OR (OLD.status = 'completed' AND NEW.completed_at IS NOT OLD.completed_at)
BEGIN
  SELECT RAISE(ABORT, 'commerce_provisioning_job_identity_is_immutable');
END;

CREATE TRIGGER trg_commerce_provisioning_job_no_delete
BEFORE DELETE ON commerce_provisioning_jobs
BEGIN
  SELECT RAISE(ABORT, 'commerce_provisioning_job_history_is_immutable');
END;
