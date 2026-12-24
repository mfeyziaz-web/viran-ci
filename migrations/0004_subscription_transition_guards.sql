-- VIRAN subscription transition integrity guards
-- Version: 0004
-- Enforces the approved state graph and the safety prerequisites for
-- operator suspension/reactivation. Authorization remains in the domain service.

CREATE TRIGGER trg_subscriptions_status_transition_guard
BEFORE UPDATE OF status ON subscriptions
WHEN OLD.status != NEW.status
BEGIN
    SELECT CASE WHEN NOT (
        (OLD.status = 'pending_provision' AND NEW.status IN ('active','failed')) OR
        (OLD.status = 'active' AND NEW.status IN ('exhausted','expired','suspended','cancelled')) OR
        (OLD.status = 'suspended' AND NEW.status IN ('active','exhausted','expired','cancelled'))
    ) THEN RAISE(ABORT, 'invalid_subscription_status_transition') END;
END;

-- Suspending must be preceded in the same D1 batch by:
-- 1) a reasoned audit record,
-- 2) termination of every live assignment (which releases capacity),
-- 3) closure/revocation of active quota leases and credentials.
CREATE TRIGGER trg_subscription_suspend_requires_safe_shutdown
BEFORE UPDATE OF status ON subscriptions
WHEN OLD.status = 'active' AND NEW.status = 'suspended'
BEGIN
    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM worker_assignments a
        WHERE a.subscription_id = NEW.id
          AND a.status IN ('provisioning','active','draining')
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_no_live_assignment') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM quota_leases l
        WHERE l.subscription_id = NEW.id AND l.status = 'active'
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_closed_leases') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1 FROM subscription_credentials c
        WHERE c.subscription_id = NEW.id AND c.status = 'active'
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_revoked_credentials') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM capacity_reservations r
        JOIN worker_assignments a ON a.id = r.assignment_id
        WHERE a.subscription_id = NEW.id
          AND r.status IN ('pending','committed')
    ) THEN RAISE(ABORT, 'subscription_suspend_requires_released_capacity') END;

    SELECT CASE WHEN
        OLD.quota_bytes IS NOT NEW.quota_bytes OR
        OLD.used_bytes IS NOT NEW.used_bytes OR
        NEW.reserved_bytes != 0 OR
        OLD.starts_at IS NOT NEW.starts_at OR
        OLD.expires_at IS NOT NEW.expires_at OR
        OLD.activated_at IS NOT NEW.activated_at OR
        OLD.ended_at IS NOT NEW.ended_at
    THEN RAISE(ABORT, 'subscription_suspend_must_preserve_entitlements') END;

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM audit_logs a
        WHERE a.target_type = 'subscription'
          AND a.target_id = NEW.id
          AND a.action = 'subscriptions.suspend'
          AND a.actor_user_id IS NOT NULL
          AND length(trim(COALESCE(a.reason,''))) > 0
          AND a.created_at = NEW.updated_at
          AND EXISTS (
              SELECT 1
              FROM users u
              JOIN user_roles ur ON ur.user_id = u.id
              JOIN role_permissions rp ON rp.role_id = ur.role_id
              JOIN permissions p ON p.id = rp.permission_id
              WHERE u.id = a.actor_user_id
                AND u.status = 'active'
                AND ur.assigned_at <= NEW.updated_at
                AND ur.revoked_at IS NULL
                AND (ur.expires_at IS NULL OR ur.expires_at > NEW.updated_at)
                AND p.code = 'subscriptions.operations.transition'
          )
    ) THEN RAISE(ABORT, 'subscription_suspension_requires_reasoned_audit') END;
END;

-- Reactivation is allowed only after a new, healthy service path exists:
-- active assignment + healthy Worker + active quota lease + active credential
-- + committed capacity reservation with every item accounted under its pool mode.
CREATE TRIGGER trg_subscription_reactivation_requires_ready_service
BEFORE UPDATE OF status ON subscriptions
WHEN OLD.status = 'suspended' AND NEW.status = 'active'
BEGIN
    SELECT CASE WHEN
        OLD.quota_bytes IS NOT NEW.quota_bytes OR
        OLD.used_bytes IS NOT NEW.used_bytes OR
        OLD.starts_at IS NOT NEW.starts_at OR
        OLD.expires_at IS NOT NEW.expires_at OR
        OLD.activated_at IS NOT NEW.activated_at OR
        OLD.ended_at IS NOT NEW.ended_at
    THEN RAISE(ABORT, 'subscription_reactivation_must_preserve_entitlements') END;

    SELECT CASE WHEN NEW.reserved_bytes != (
        SELECT COALESCE(SUM(l.remaining_bytes),0)
          FROM quota_leases l
         WHERE l.subscription_id = NEW.id AND l.status = 'active'
    ) THEN RAISE(ABORT, 'subscription_reactivation_reserved_bytes_mismatch') END;

    SELECT CASE WHEN NEW.expires_at IS NOT NULL AND NEW.expires_at <= NEW.updated_at
        THEN RAISE(ABORT, 'subscription_reactivation_after_expiry') END;

    SELECT CASE WHEN NEW.used_bytes + NEW.reserved_bytes >= NEW.quota_bytes
        THEN RAISE(ABORT, 'subscription_reactivation_without_remaining_quota') END;

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
        FROM worker_assignments a
        JOIN workers w ON w.id = a.worker_id AND w.account_id = a.account_id
        JOIN quota_leases l ON l.assignment_id = a.id
                           AND l.subscription_id = a.subscription_id
        JOIN capacity_reservations r ON r.assignment_id = a.id
                                    AND r.subscription_id = a.subscription_id
        JOIN subscription_credentials c ON c.subscription_id = a.subscription_id
        WHERE a.subscription_id = NEW.id
          AND a.status = 'active'
          AND w.status = 'active'
          AND l.status = 'active'
          AND l.remaining_bytes > 0
          AND l.expires_at > NEW.updated_at
          AND c.status = 'active'
          AND r.status = 'committed'
          AND EXISTS (
              SELECT 1
              FROM capacity_reservation_items i
              JOIN capacity_pools p ON p.id = i.capacity_pool_id
              WHERE i.reservation_id = r.id
                AND (
                    (p.accounting_mode = 'measured'
                     AND i.reserved_remaining_amount > 0
                     AND i.committed_remaining_amount = 0)
                    OR
                    (p.accounting_mode = 'commitment'
                     AND i.committed_remaining_amount > 0
                     AND i.reserved_remaining_amount = 0)
                )
          )
          AND NOT EXISTS (
              SELECT 1
              FROM capacity_reservation_items i
              JOIN capacity_pools p ON p.id = i.capacity_pool_id
              WHERE i.reservation_id = r.id
                AND NOT (
                    (p.accounting_mode = 'measured'
                     AND i.reserved_remaining_amount > 0
                     AND i.committed_remaining_amount = 0)
                    OR
                    (p.accounting_mode = 'commitment'
                     AND i.committed_remaining_amount > 0
                     AND i.reserved_remaining_amount = 0)
                )
          )
    ) THEN RAISE(ABORT, 'subscription_reactivation_requires_healthy_worker_lease_credential_and_capacity') END;

    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM audit_logs a
        WHERE a.target_type = 'subscription'
          AND a.target_id = NEW.id
          AND a.action = 'subscriptions.reactivate'
          AND a.actor_user_id IS NOT NULL
          AND length(trim(COALESCE(a.reason,''))) > 0
          AND a.created_at = NEW.updated_at
          AND EXISTS (
              SELECT 1
              FROM users u
              JOIN user_roles ur ON ur.user_id = u.id
              JOIN role_permissions rp ON rp.role_id = ur.role_id
              JOIN permissions p ON p.id = rp.permission_id
              WHERE u.id = a.actor_user_id
                AND u.status = 'active'
                AND ur.assigned_at <= NEW.updated_at
                AND ur.revoked_at IS NULL
                AND (ur.expires_at IS NULL OR ur.expires_at > NEW.updated_at)
                AND p.code = 'subscriptions.operations.transition'
          )
    ) THEN RAISE(ABORT, 'subscription_reactivation_requires_reasoned_audit') END;
END;
