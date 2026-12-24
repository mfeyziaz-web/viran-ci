-- VIRAN Integrated Core Platform + Financial Commerce Schema
-- DRAFT ONLY. NOT A MIGRATION. No production D1 database has been changed.
-- Built from the independently tested core and financial drafts after user approval
-- of the purchase/refund/outbox posting contract.
-- SQLite STRICT; UTC Unix milliseconds; money integer IRR; byte counts integer.
-- Validate on SQLite, then disposable D1, before any versioned migration.

-- VIRAN Core Platform Schema
-- DRAFT ONLY. NOT A MIGRATION. This is an integration draft for identity,
-- catalog/orders/subscriptions, quota metering, Cloudflare infrastructure,
-- Worker assignments and capacity accounting. Wallet/financial ledger, audit
-- hardening, outbox processing and D1-specific tests are not yet integrated.
-- All timestamps UTC Unix milliseconds; money integer IRR; usage/capacity
-- integer units. Run only in disposable SQLite/D1 test environments.
-- Existing capacity triggers/indexes are carried forward from the tested draft.

-- VIRAN Core Platform Schema: Identity + Commerce + Infrastructure + Capacity
-- DRAFT ONLY. NOT A MIGRATION. Financial ledger/wallet domain is intentionally
-- not yet merged; this file must not be deployed until that domain and D1 tests
-- are completed.
-- Derived from approved identity, commerce, infrastructure and capacity contracts.
-- All timestamps are UTC Unix milliseconds. Money uses integer IRR; byte counts
-- use integer bytes. No secrets in customer-facing records.

CREATE TABLE users (
    id TEXT PRIMARY KEY,
    display_name TEXT,
    status TEXT NOT NULL CHECK (status IN ('active','suspended','pending','closed')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    suspended_at INTEGER,
    closed_at INTEGER
) STRICT;

CREATE TABLE user_identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    provider TEXT NOT NULL CHECK (provider IN ('telegram')),
    provider_user_id TEXT NOT NULL,
    username TEXT,
    first_name TEXT,
    last_name TEXT,
    is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    UNIQUE(provider, provider_user_id),
    UNIQUE(id, user_id)
) STRICT;
CREATE INDEX idx_user_identities_user ON user_identities(user_id);

CREATE TABLE roles (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    is_system INTEGER NOT NULL DEFAULT 1 CHECK (is_system IN (0,1)),
    created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE permissions (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE role_permissions (
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(role_id, permission_id)
) STRICT;

CREATE TABLE user_roles (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
    assigned_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
    assigned_at INTEGER NOT NULL,
    expires_at INTEGER,
    revoked_at INTEGER,
    revoked_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
    CHECK (revoked_at IS NULL OR revoked_by IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX uq_user_roles_active
    ON user_roles(user_id, role_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_user_roles_user ON user_roles(user_id, revoked_at, expires_at);

CREATE TABLE products (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL CHECK (status IN ('draft','active','archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE product_versions (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes > 0 AND quota_bytes <= 9007199254740991),
    duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0),
    price_irr INTEGER NOT NULL CHECK (price_irr >= 0 AND price_irr <= 9007199254740991),
    currency_code TEXT NOT NULL CHECK (currency_code = 'IRR'),
    display_quota_value INTEGER NOT NULL CHECK (display_quota_value > 0),
    display_quota_unit TEXT NOT NULL CHECK (display_quota_unit IN ('GB','GiB')),
    status TEXT NOT NULL CHECK (status IN ('draft','active','retired')),
    valid_from INTEGER,
    valid_until INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE(product_id, version_number),
    UNIQUE(id, product_id),
    CHECK (valid_until IS NULL OR valid_from IS NULL OR valid_until > valid_from)
) STRICT;
CREATE UNIQUE INDEX uq_product_one_active_version
    ON product_versions(product_id) WHERE status = 'active';

CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    order_number TEXT NOT NULL UNIQUE,
    customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    status TEXT NOT NULL CHECK (status IN (
        'pending_payment','paid','provisioning','completed','failed',
        'cancelled','refund_pending','refunded'
    )),
    currency_code TEXT NOT NULL CHECK (currency_code = 'IRR'),
    subtotal_irr INTEGER NOT NULL CHECK (subtotal_irr >= 0),
    discount_irr INTEGER NOT NULL DEFAULT 0 CHECK (discount_irr >= 0),
    total_irr INTEGER NOT NULL CHECK (total_irr >= 0),
    idempotency_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    paid_at INTEGER,
    completed_at INTEGER,
    cancelled_at INTEGER,
    provisioning_deadline_at INTEGER,
    failure_code TEXT,
    failure_detail_safe TEXT,
    UNIQUE(customer_user_id, idempotency_key),
    UNIQUE(id, customer_user_id),
    CHECK (discount_irr <= subtotal_irr),
    CHECK (total_irr = subtotal_irr - discount_irr)
) STRICT;
CREATE INDEX idx_orders_customer_created ON orders(customer_user_id, created_at);
CREATE INDEX idx_orders_status_created ON orders(status, created_at);

CREATE TABLE order_items (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    customer_user_id TEXT NOT NULL,
    product_id TEXT NOT NULL,
    product_version_id TEXT NOT NULL,
    snapshot_title TEXT NOT NULL,
    snapshot_quota_bytes INTEGER NOT NULL CHECK (snapshot_quota_bytes > 0),
    snapshot_duration_seconds INTEGER NOT NULL CHECK (snapshot_duration_seconds > 0),
    snapshot_unit_price_irr INTEGER NOT NULL CHECK (snapshot_unit_price_irr >= 0),
    snapshot_currency_code TEXT NOT NULL CHECK (snapshot_currency_code = 'IRR'),
    quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity = 1),
    line_total_irr INTEGER NOT NULL CHECK (line_total_irr >= 0),
    created_at INTEGER NOT NULL,
    FOREIGN KEY(order_id, customer_user_id)
        REFERENCES orders(id, customer_user_id) ON DELETE RESTRICT,
    FOREIGN KEY(product_version_id, product_id)
        REFERENCES product_versions(id, product_id) ON DELETE RESTRICT,
    UNIQUE(id, customer_user_id)
) STRICT;
CREATE INDEX idx_order_items_order ON order_items(order_id);

CREATE TABLE subscriptions (
    id TEXT PRIMARY KEY,
    customer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    order_item_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN (
        'pending_provision','active','exhausted','expired',
        'suspended','failed','cancelled'
    )),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes > 0 AND quota_bytes <= 9007199254740991),
    used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0 AND used_bytes <= 9007199254740991),
    reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0 AND reserved_bytes <= 9007199254740991),
    starts_at INTEGER,
    expires_at INTEGER,
    activated_at INTEGER,
    ended_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(order_item_id, customer_user_id)
        REFERENCES order_items(id, customer_user_id) ON DELETE RESTRICT,
    CHECK (expires_at IS NULL OR starts_at IS NOT NULL),
    CHECK (activated_at IS NULL OR starts_at IS NOT NULL)
) STRICT;
CREATE INDEX idx_subscriptions_customer_status
    ON subscriptions(customer_user_id, status);
CREATE INDEX idx_subscriptions_status_expiry
    ON subscriptions(status, expires_at);

CREATE TABLE subscription_credentials (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    credential_type TEXT NOT NULL,
    credential_hash TEXT,
    credential_ciphertext TEXT,
    credential_key_version INTEGER,
    credential_version INTEGER NOT NULL CHECK (credential_version > 0),
    status TEXT NOT NULL CHECK (status IN ('active','revoked','rotated')),
    created_at INTEGER NOT NULL,
    revoked_at INTEGER,
    last_used_at INTEGER,
    CHECK (
        (credential_hash IS NOT NULL AND credential_ciphertext IS NULL AND credential_key_version IS NULL)
        OR
        (credential_hash IS NULL AND credential_ciphertext IS NOT NULL AND credential_key_version > 0)
    )
) STRICT;
CREATE UNIQUE INDEX uq_subscription_credential_hash
    ON subscription_credentials(credential_hash) WHERE credential_hash IS NOT NULL;
CREATE UNIQUE INDEX uq_subscription_credential_active
    ON subscription_credentials(subscription_id) WHERE status = 'active';

CREATE TABLE cloudflare_accounts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL UNIQUE,
    cloudflare_account_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN (
        'active','management_degraded','suspected','unhealthy',
        'recovering','disabled'
    )),
    api_token_ciphertext TEXT NOT NULL CHECK (length(api_token_ciphertext) > 0),
    token_key_version INTEGER NOT NULL CHECK (token_key_version > 0),
    token_fingerprint TEXT,
    last_api_success_at INTEGER,
    last_api_failure_at INTEGER,
    last_api_error_code TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    disabled_at INTEGER
) STRICT;
CREATE INDEX idx_cloudflare_accounts_status_updated
    ON cloudflare_accounts(status, updated_at);

CREATE TABLE workers (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES cloudflare_accounts(id) ON DELETE RESTRICT,
    worker_name TEXT NOT NULL,
    service_url TEXT,
    status TEXT NOT NULL CHECK (status IN (
        'provisioning','active','degraded','suspected','unhealthy',
        'recovering','disabled','deleted'
    )),
    protocol_capabilities_json TEXT NOT NULL CHECK (json_valid(protocol_capabilities_json)),
    region_hint TEXT,
    last_heartbeat_at INTEGER,
    last_service_check_at INTEGER,
    last_service_success_at INTEGER,
    consecutive_heartbeat_failures INTEGER NOT NULL DEFAULT 0
        CHECK (consecutive_heartbeat_failures >= 0),
    consecutive_service_failures INTEGER NOT NULL DEFAULT 0
        CHECK (consecutive_service_failures >= 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    disabled_at INTEGER,
    UNIQUE(id, account_id),
    UNIQUE(account_id, worker_name)
) STRICT;
CREATE INDEX idx_workers_account_status ON workers(account_id, status);
CREATE INDEX idx_workers_status_service_check ON workers(status, last_service_check_at);

CREATE TABLE worker_selection_decisions (
    id TEXT PRIMARY KEY,
    operation_type TEXT NOT NULL CHECK (operation_type IN ('normal','failover')),
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    selected_worker_id TEXT,
    selected_account_id TEXT,
    decision_reason TEXT NOT NULL,
    algorithm_version TEXT NOT NULL,
    capacity_policy_version TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (
        (selected_worker_id IS NULL AND selected_account_id IS NULL) OR
        (selected_worker_id IS NOT NULL AND selected_account_id IS NOT NULL)
    ),
    FOREIGN KEY (selected_worker_id, selected_account_id)
        REFERENCES workers(id, account_id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_worker_selection_decisions_subscription
    ON worker_selection_decisions(subscription_id, created_at);

CREATE TABLE worker_selection_candidates (
    id TEXT PRIMARY KEY,
    decision_id TEXT NOT NULL REFERENCES worker_selection_decisions(id) ON DELETE RESTRICT,
    worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE RESTRICT,
    eligibility_status TEXT NOT NULL CHECK (eligibility_status IN ('eligible','rejected')),
    rejection_reason TEXT,
    ranking_score INTEGER,
    ranking_details_json TEXT CHECK (
        ranking_details_json IS NULL OR json_valid(ranking_details_json)
    ),
    candidate_rank INTEGER CHECK (candidate_rank IS NULL OR candidate_rank > 0),
    created_at INTEGER NOT NULL,
    UNIQUE(decision_id, worker_id)
) STRICT;
CREATE UNIQUE INDEX uq_worker_candidate_rank
    ON worker_selection_candidates(decision_id, candidate_rank)
    WHERE candidate_rank IS NOT NULL;

CREATE TABLE worker_assignments (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    worker_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    status TEXT NOT NULL CHECK (status IN (
        'provisioning','active','draining','ended','failed','revoked'
    )),
    operation_type TEXT NOT NULL CHECK (operation_type IN ('normal','failover')),
    idempotency_key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    provisioning_started_at INTEGER,
    activated_at INTEGER,
    draining_at INTEGER,
    ended_at INTEGER,
    failure_code TEXT,
    failure_detail TEXT,
    created_by_decision_id TEXT REFERENCES worker_selection_decisions(id) ON DELETE RESTRICT,
    UNIQUE(id, subscription_id),
    UNIQUE(id, worker_id, account_id),
    UNIQUE(id, subscription_id, worker_id),
    UNIQUE(subscription_id, generation),
    FOREIGN KEY (worker_id, account_id)
        REFERENCES workers(id, account_id) ON DELETE RESTRICT,
    CHECK (ended_at IS NULL OR status IN ('ended','failed','revoked')),
    CHECK (status NOT IN ('ended','failed','revoked') OR ended_at IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX uq_worker_assignments_one_active_per_subscription
    ON worker_assignments(subscription_id) WHERE status = 'active';
CREATE INDEX idx_worker_assignments_subscription_created
    ON worker_assignments(subscription_id, created_at);
CREATE INDEX idx_worker_assignments_worker_status
    ON worker_assignments(worker_id, status);

CREATE TRIGGER trg_worker_assignments_valid_transition
BEFORE UPDATE OF status ON worker_assignments
WHEN OLD.status != NEW.status
BEGIN
    SELECT CASE WHEN NOT (
        (OLD.status = 'provisioning' AND NEW.status IN ('active','failed','revoked')) OR
        (OLD.status = 'active' AND NEW.status IN ('draining','ended','failed','revoked')) OR
        (OLD.status = 'draining' AND NEW.status IN ('ended','failed','revoked'))
    ) THEN RAISE(ABORT, 'invalid_worker_assignment_transition') END;
END;

CREATE TABLE quota_leases (
    id TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE RESTRICT,
    assignment_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    granted_bytes INTEGER NOT NULL CHECK (granted_bytes > 0 AND granted_bytes <= 9007199254740991),
    consumed_reported_bytes INTEGER NOT NULL DEFAULT 0
        CHECK (consumed_reported_bytes >= 0 AND consumed_reported_bytes <= 9007199254740991),
    remaining_bytes INTEGER NOT NULL CHECK (remaining_bytes >= 0 AND remaining_bytes <= 9007199254740991),
    status TEXT NOT NULL CHECK (status IN ('active','exhausted','expired','revoked')),
    idempotency_key TEXT NOT NULL UNIQUE,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    closed_at INTEGER,
    UNIQUE(id, subscription_id, assignment_id),
    FOREIGN KEY(assignment_id, subscription_id)
        REFERENCES worker_assignments(id, subscription_id) ON DELETE RESTRICT,
    FOREIGN KEY(assignment_id, subscription_id, worker_id)
        REFERENCES worker_assignments(id, subscription_id, worker_id) ON DELETE RESTRICT,
    CHECK (remaining_bytes <= granted_bytes),
    CHECK (consumed_reported_bytes <= granted_bytes),
    CHECK (expires_at > issued_at),
    CHECK ((status = 'active' AND closed_at IS NULL) OR
           (status != 'active' AND closed_at IS NOT NULL))
) STRICT;
CREATE INDEX idx_quota_leases_subscription_status
    ON quota_leases(subscription_id, status, expires_at);
CREATE INDEX idx_quota_leases_assignment_status
    ON quota_leases(assignment_id, status);

CREATE TABLE usage_batches (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL UNIQUE,
    subscription_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    lease_id TEXT NOT NULL,
    sequence_number INTEGER NOT NULL CHECK (sequence_number >= 0),
    bytes_up INTEGER NOT NULL CHECK (bytes_up >= 0 AND bytes_up <= 9007199254740991),
    bytes_down INTEGER NOT NULL CHECK (bytes_down >= 0 AND bytes_down <= 9007199254740991),
    billable_bytes INTEGER NOT NULL CHECK (billable_bytes >= 0 AND billable_bytes <= 9007199254740991),
    observed_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    payload_hash TEXT NOT NULL,
    integrity_status TEXT NOT NULL CHECK (integrity_status IN ('received','validated','rejected','quarantined')),
    UNIQUE(lease_id, sequence_number),
    FOREIGN KEY(lease_id, subscription_id, assignment_id)
        REFERENCES quota_leases(id, subscription_id, assignment_id) ON DELETE RESTRICT,
    FOREIGN KEY(assignment_id, subscription_id, worker_id)
        REFERENCES worker_assignments(id, subscription_id, worker_id) ON DELETE RESTRICT,
    CHECK (billable_bytes = bytes_up + bytes_down)
) STRICT;
CREATE INDEX idx_usage_batches_subscription_received
    ON usage_batches(subscription_id, received_at);
CREATE INDEX idx_usage_batches_worker_received
    ON usage_batches(worker_id, received_at);
CREATE INDEX idx_usage_batches_assignment_sequence
    ON usage_batches(assignment_id, sequence_number);


CREATE TRIGGER trg_usage_batch_insert_guard
BEFORE INSERT ON usage_batches
WHEN NEW.integrity_status != 'received'
BEGIN
    SELECT RAISE(ABORT, 'usage_batch_must_start_as_received');
END;

CREATE TRIGGER trg_usage_batch_validation_guard
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status = 'received' AND NEW.integrity_status = 'validated'
BEGIN
    SELECT CASE WHEN NEW.billable_bytes >
        (SELECT granted_bytes - consumed_reported_bytes
         FROM quota_leases WHERE id = NEW.lease_id)
        THEN RAISE(ABORT, 'usage_exceeds_lease_grant') END;

    SELECT CASE WHEN
        (SELECT used_bytes + NEW.billable_bytes > quota_bytes
         FROM subscriptions WHERE id = NEW.subscription_id)
        THEN RAISE(ABORT, 'usage_exceeds_subscription_quota') END;

    SELECT CASE WHEN
        (SELECT status = 'active' AND
                (remaining_bytes < NEW.billable_bytes OR
                 (SELECT reserved_bytes FROM subscriptions
                  WHERE id = NEW.subscription_id) < NEW.billable_bytes)
         FROM quota_leases WHERE id = NEW.lease_id)
        THEN RAISE(ABORT, 'active_lease_reservation_insufficient') END;
END;

CREATE TRIGGER trg_usage_batch_validation_apply
AFTER UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status = 'received' AND NEW.integrity_status = 'validated'
BEGIN
    UPDATE subscriptions
       SET used_bytes = used_bytes + NEW.billable_bytes,
           reserved_bytes = CASE
             WHEN used_bytes + NEW.billable_bytes >= quota_bytes THEN 0
             WHEN (SELECT status FROM quota_leases WHERE id = NEW.lease_id) = 'active'
             THEN reserved_bytes - NEW.billable_bytes
             ELSE reserved_bytes
           END,
           status = CASE
             WHEN used_bytes + NEW.billable_bytes >= quota_bytes
              AND status IN ('active','suspended') THEN 'exhausted'
             ELSE status
           END,
           ended_at = CASE
             WHEN used_bytes + NEW.billable_bytes >= quota_bytes
              AND status IN ('active','suspended') THEN NEW.received_at
             ELSE ended_at
           END,
           updated_at = NEW.received_at
     WHERE id = NEW.subscription_id;

    UPDATE quota_leases
       SET consumed_reported_bytes = consumed_reported_bytes + NEW.billable_bytes,
           remaining_bytes = CASE
             WHEN status = 'active' THEN remaining_bytes - NEW.billable_bytes
             ELSE remaining_bytes
           END,
           status = CASE
             WHEN status = 'active' AND remaining_bytes = NEW.billable_bytes
             THEN 'exhausted'
             ELSE status
           END,
           closed_at = CASE
             WHEN status = 'active' AND remaining_bytes = NEW.billable_bytes
             THEN NEW.received_at
             ELSE closed_at
           END
     WHERE id = NEW.lease_id;

    UPDATE quota_leases
       SET status = 'revoked',
           remaining_bytes = 0,
           closed_at = NEW.received_at
     WHERE subscription_id = NEW.subscription_id
       AND id != NEW.lease_id
       AND status = 'active'
       AND (SELECT status FROM subscriptions WHERE id = NEW.subscription_id) = 'exhausted';
END;

CREATE TRIGGER trg_usage_batch_state_guard
BEFORE UPDATE ON usage_batches
WHEN OLD.integrity_status != 'received'
  OR NEW.id IS NOT OLD.id
  OR NEW.batch_id IS NOT OLD.batch_id
  OR NEW.subscription_id IS NOT OLD.subscription_id
  OR NEW.assignment_id IS NOT OLD.assignment_id
  OR NEW.worker_id IS NOT OLD.worker_id
  OR NEW.lease_id IS NOT OLD.lease_id
  OR NEW.sequence_number IS NOT OLD.sequence_number
  OR NEW.bytes_up IS NOT OLD.bytes_up
  OR NEW.bytes_down IS NOT OLD.bytes_down
  OR NEW.billable_bytes IS NOT OLD.billable_bytes
  OR NEW.observed_at IS NOT OLD.observed_at
  OR NEW.received_at IS NOT OLD.received_at
  OR NEW.idempotency_key IS NOT OLD.idempotency_key
  OR NEW.payload_hash IS NOT OLD.payload_hash
BEGIN
    SELECT RAISE(ABORT, 'usage_batch_is_immutable_after_receipt');
END;

CREATE TRIGGER trg_usage_batch_status_transition
BEFORE UPDATE OF integrity_status ON usage_batches
WHEN OLD.integrity_status != NEW.integrity_status
BEGIN
    SELECT CASE WHEN NOT (
        OLD.integrity_status = 'received'
        AND NEW.integrity_status IN ('validated','rejected','quarantined')
    ) THEN RAISE(ABORT, 'invalid_usage_batch_status_transition') END;
END;

-- A failover assignment cannot become active until its selected worker is healthy
-- and its own capacity reservation is committed. The partial unique index above
-- guarantees there is no second active assignment for the same subscription.
CREATE TRIGGER trg_failover_activation_requires_committed_capacity
BEFORE UPDATE OF status ON worker_assignments
WHEN OLD.status != NEW.status
 AND NEW.status = 'active'
 AND NEW.operation_type = 'failover'
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
          FROM workers w
          JOIN worker_selection_decisions d
            ON d.id = NEW.created_by_decision_id
           AND d.subscription_id = NEW.subscription_id
           AND d.operation_type = 'failover'
           AND d.selected_worker_id = NEW.worker_id
           AND d.selected_account_id = NEW.account_id
          JOIN capacity_reservations r
            ON r.assignment_id = NEW.id
           AND r.subscription_id = NEW.subscription_id
           AND r.decision_id = d.id
           AND r.operation_type = 'failover'
           AND r.status = 'committed'
         WHERE w.id = NEW.worker_id
           AND w.account_id = NEW.account_id
           AND w.status = 'active'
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
    ) THEN RAISE(ABORT, 'failover_activation_requires_healthy_worker_and_committed_capacity') END;
END;

CREATE TABLE capacity_pools (
    id TEXT PRIMARY KEY,
    account_id TEXT REFERENCES cloudflare_accounts(id) ON DELETE RESTRICT,
    worker_id TEXT REFERENCES workers(id) ON DELETE RESTRICT,
    resource_type TEXT NOT NULL,
    unit TEXT NOT NULL CHECK (length(unit) > 0),
    accounting_mode TEXT NOT NULL CHECK (accounting_mode IN ('measured','commitment')),
    measurement_kind TEXT NOT NULL CHECK (measurement_kind IN ('cumulative','delta','gauge')),
    nominal_limit INTEGER CHECK (nominal_limit IS NULL OR nominal_limit >= 0),
    operational_limit INTEGER CHECK (operational_limit IS NULL OR operational_limit >= 0),
    consumed_amount INTEGER NOT NULL DEFAULT 0 CHECK (consumed_amount >= 0),
    committed_amount INTEGER NOT NULL DEFAULT 0 CHECK (committed_amount >= 0),
    reserved_amount INTEGER NOT NULL DEFAULT 0 CHECK (reserved_amount >= 0),
    is_over_capacity INTEGER NOT NULL DEFAULT 0 CHECK (is_over_capacity IN (0,1)),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    measured_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK ((account_id IS NOT NULL AND worker_id IS NULL) OR
           (account_id IS NULL AND worker_id IS NOT NULL)),
    CHECK ((accounting_mode = 'measured' AND committed_amount = 0) OR
           (accounting_mode = 'commitment' AND consumed_amount = 0)),
    CHECK (consumed_amount <= 9007199254740991),
    CHECK (committed_amount <= 9007199254740991),
    CHECK (reserved_amount <= 9007199254740991)
) STRICT;
CREATE UNIQUE INDEX uq_capacity_pool_account_resource
    ON capacity_pools(account_id, resource_type) WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX uq_capacity_pool_worker_resource
    ON capacity_pools(worker_id, resource_type) WHERE worker_id IS NOT NULL;

CREATE TRIGGER trg_capacity_pool_contract_immutable
BEFORE UPDATE OF accounting_mode, measurement_kind, unit, resource_type,
                 account_id, worker_id ON capacity_pools
WHEN OLD.accounting_mode != NEW.accounting_mode
  OR OLD.measurement_kind != NEW.measurement_kind
  OR OLD.unit != NEW.unit
  OR OLD.resource_type != NEW.resource_type
  OR OLD.account_id IS NOT NEW.account_id
  OR OLD.worker_id IS NOT NEW.worker_id
BEGIN
    SELECT RAISE(ABORT, 'capacity_pool_contract_is_immutable');
END;

CREATE TABLE capacity_reservations (
    id TEXT PRIMARY KEY,
    operation_type TEXT NOT NULL CHECK (operation_type IN ('normal','failover')),
    subscription_id TEXT NOT NULL,
    assignment_id TEXT NOT NULL,
    decision_id TEXT UNIQUE REFERENCES worker_selection_decisions(id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('pending','committed','released','expired','failed')),
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    released_at INTEGER,
    UNIQUE(assignment_id),
    UNIQUE(id, assignment_id),
    FOREIGN KEY (assignment_id, subscription_id)
        REFERENCES worker_assignments(id, subscription_id) ON DELETE RESTRICT,
    CHECK ((status IN ('released','expired','failed') AND released_at IS NOT NULL) OR
           (status IN ('pending','committed') AND released_at IS NULL))
) STRICT;

CREATE TABLE capacity_report_inbox (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    source_instance_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    source_event_id TEXT,
    payload_hash TEXT NOT NULL,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    account_id TEXT REFERENCES cloudflare_accounts(id) ON DELETE RESTRICT,
    worker_id TEXT REFERENCES workers(id) ON DELETE RESTRICT,
    assignment_id TEXT REFERENCES worker_assignments(id) ON DELETE RESTRICT,
    capacity_pool_id TEXT REFERENCES capacity_pools(id) ON DELETE RESTRICT,
    observed_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    processing_status TEXT NOT NULL CHECK (processing_status IN (
        'received','recorded','applied','rejected','quarantined'
    )),
    processed_at INTEGER,
    rejection_code TEXT,
    UNIQUE(source, source_instance_id, idempotency_key)
) STRICT;
CREATE UNIQUE INDEX uq_capacity_inbox_source_event
    ON capacity_report_inbox(source, source_instance_id, source_event_id)
    WHERE source_event_id IS NOT NULL;
CREATE INDEX idx_capacity_inbox_status_received
    ON capacity_report_inbox(processing_status, received_at);

CREATE TABLE capacity_observations (
    id TEXT PRIMARY KEY,
    inbox_id TEXT NOT NULL UNIQUE REFERENCES capacity_report_inbox(id) ON DELETE RESTRICT,
    observation_purpose TEXT NOT NULL CHECK (
        observation_purpose IN ('capacity_accounting','telemetry_only')
    ),
    capacity_pool_id TEXT REFERENCES capacity_pools(id) ON DELETE RESTRICT,
    account_id TEXT REFERENCES cloudflare_accounts(id) ON DELETE RESTRICT,
    worker_id TEXT REFERENCES workers(id) ON DELETE RESTRICT,
    assignment_id TEXT REFERENCES worker_assignments(id) ON DELETE RESTRICT,
    metric_type TEXT NOT NULL,
    metric_value INTEGER NOT NULL,
    unit TEXT NOT NULL,
    measurement_kind TEXT NOT NULL CHECK (
        measurement_kind IN ('cumulative','delta','gauge')
    ),
    measurement_epoch TEXT NOT NULL,
    sequence_number INTEGER NOT NULL CHECK (sequence_number >= 0),
    stream_id TEXT NOT NULL,
    source TEXT NOT NULL,
    source_instance_id TEXT NOT NULL,
    source_event_id TEXT,
    registry_version TEXT NOT NULL,
    confidence_bps INTEGER NOT NULL CHECK (confidence_bps BETWEEN 0 AND 10000),
    is_estimated INTEGER NOT NULL CHECK (is_estimated IN (0,1)),
    observed_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (
        (account_id IS NOT NULL AND worker_id IS NULL AND assignment_id IS NULL) OR
        (account_id IS NULL AND worker_id IS NOT NULL AND assignment_id IS NULL) OR
        (account_id IS NULL AND worker_id IS NULL AND assignment_id IS NOT NULL)
    ),
    CHECK (
        (observation_purpose = 'capacity_accounting'
            AND capacity_pool_id IS NOT NULL AND assignment_id IS NOT NULL) OR
        (observation_purpose = 'telemetry_only' AND capacity_pool_id IS NULL)
    ),
    FOREIGN KEY (assignment_id) REFERENCES worker_assignments(id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX uq_capacity_observation_sequence
    ON capacity_observations(
        source, source_instance_id, assignment_id, capacity_pool_id,
        metric_type, stream_id, measurement_epoch, sequence_number
    ) WHERE assignment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_capacity_observation_delta_event
    ON capacity_observations(source, source_instance_id, source_event_id)
    WHERE source_event_id IS NOT NULL;
CREATE INDEX idx_capacity_observations_pool_time
    ON capacity_observations(capacity_pool_id, observed_at);
CREATE INDEX idx_capacity_observations_assignment_epoch
    ON capacity_observations(assignment_id, measurement_epoch, sequence_number);

CREATE TRIGGER trg_capacity_observations_validate_scope
BEFORE INSERT ON capacity_observations
WHEN NEW.observation_purpose = 'capacity_accounting'
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
        FROM worker_assignments a
        JOIN workers w ON w.id = a.worker_id AND w.account_id = a.account_id
        JOIN capacity_pools p ON p.id = NEW.capacity_pool_id
        WHERE a.id = NEW.assignment_id
          AND NEW.unit = p.unit
          AND NEW.metric_type = p.resource_type
          AND NEW.measurement_kind = p.measurement_kind
          AND (
            (p.worker_id IS NOT NULL AND p.worker_id = a.worker_id) OR
            (p.account_id IS NOT NULL AND p.account_id = a.account_id)
          )
    ) THEN RAISE(ABORT, 'capacity_observation_pool_scope_mismatch') END;
END;

CREATE TABLE capacity_reservation_items (
    id TEXT PRIMARY KEY,
    reservation_id TEXT NOT NULL REFERENCES capacity_reservations(id) ON DELETE RESTRICT,
    capacity_pool_id TEXT NOT NULL REFERENCES capacity_pools(id) ON DELETE RESTRICT,
    requested_amount INTEGER NOT NULL CHECK (requested_amount > 0),
    reserved_remaining_amount INTEGER NOT NULL DEFAULT 0 CHECK (reserved_remaining_amount >= 0),
    committed_remaining_amount INTEGER NOT NULL DEFAULT 0 CHECK (committed_remaining_amount >= 0),
    consumed_amount INTEGER NOT NULL DEFAULT 0 CHECK (consumed_amount >= 0),
    released_amount INTEGER NOT NULL DEFAULT 0 CHECK (released_amount >= 0),
    overage_amount INTEGER NOT NULL DEFAULT 0 CHECK (overage_amount >= 0),
    item_state TEXT NOT NULL DEFAULT 'reserved' CHECK (
        item_state IN ('reserved','committed','awaiting_measurement','released')
    ),
    baseline_observation_id TEXT REFERENCES capacity_observations(id) ON DELETE RESTRICT,
    last_observation_id TEXT REFERENCES capacity_observations(id) ON DELETE RESTRICT,
    release_observation_id TEXT REFERENCES capacity_observations(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    transition_at INTEGER,
    UNIQUE(reservation_id, capacity_pool_id),
    CHECK (overage_amount <= consumed_amount)
) STRICT;
CREATE INDEX idx_capacity_reservation_items_pool_state
    ON capacity_reservation_items(capacity_pool_id, item_state);
CREATE INDEX idx_capacity_reservation_items_reservation_state
    ON capacity_reservation_items(reservation_id, item_state);

CREATE TRIGGER trg_capacity_reservation_item_pool_scope
BEFORE INSERT ON capacity_reservation_items
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
        FROM capacity_reservations r
        JOIN worker_assignments a ON a.id = r.assignment_id
        JOIN capacity_pools p ON p.id = NEW.capacity_pool_id
        WHERE r.id = NEW.reservation_id
          AND (
            (p.worker_id IS NOT NULL AND p.worker_id = a.worker_id) OR
            (p.account_id IS NOT NULL AND p.account_id = a.account_id)
          )
    ) THEN RAISE(ABORT, 'reservation_item_pool_scope_mismatch') END;
END;

CREATE TRIGGER trg_capacity_reservation_item_identity_immutable
BEFORE UPDATE OF reservation_id, capacity_pool_id ON capacity_reservation_items
WHEN OLD.reservation_id != NEW.reservation_id
  OR OLD.capacity_pool_id != NEW.capacity_pool_id
BEGIN
    SELECT RAISE(ABORT, 'reservation_item_identity_is_immutable');
END;


-- Accounting Event DDL and projection triggers follow.
-- VIRAN: Capacity Accounting Events (DRAFT / NOT A MIGRATION)
-- Target: Cloudflare D1 / SQLite STRICT
-- Branch: develop
--
-- Preconditions:
--   capacity_pools, worker_assignments, capacity_reservations,
--   capacity_reservation_items, capacity_observations already exist.
--   Their column names and composite constraints must be reconciled against
--   the final consolidated DDL before this fragment is executable.
--
-- This file is an additive design draft. It has NOT been applied to D1.
-- Apply only after schema review and tests against a disposable D1 database.

CREATE TABLE capacity_accounting_events (
    id                      TEXT PRIMARY KEY,
    capacity_pool_id        TEXT NOT NULL,
    reservation_id          TEXT,
    reservation_item_id     TEXT,
    assignment_id           TEXT,
    observation_id          TEXT,

    event_type              TEXT NOT NULL CHECK (
        event_type IN (
            'reserve', 'commit', 'consume', 'release',
            'late_adjustment', 'reconciliation_adjustment'
        )
    ),
    accounting_mode         TEXT NOT NULL CHECK (
        accounting_mode IN ('measured', 'commitment')
    ),
    unit                    TEXT NOT NULL CHECK (length(unit) > 0),

    delta_reserved_amount   INTEGER NOT NULL DEFAULT 0,
    delta_consumed_amount   INTEGER NOT NULL DEFAULT 0,
    delta_committed_amount  INTEGER NOT NULL DEFAULT 0,
    delta_released_amount   INTEGER NOT NULL DEFAULT 0,
    delta_overage_amount    INTEGER NOT NULL DEFAULT 0,

    idempotency_key         TEXT NOT NULL UNIQUE,
    reverses_event_id       TEXT UNIQUE,
    reason_code             TEXT,
    occurred_at             INTEGER NOT NULL,
    recorded_at             INTEGER NOT NULL,
    metadata_json           TEXT CHECK (
        metadata_json IS NULL OR json_valid(metadata_json)
    ),

    FOREIGN KEY (capacity_pool_id)
        REFERENCES capacity_pools(id) ON DELETE RESTRICT,
    FOREIGN KEY (reservation_id)
        REFERENCES capacity_reservations(id) ON DELETE RESTRICT,
    FOREIGN KEY (reservation_item_id)
        REFERENCES capacity_reservation_items(id) ON DELETE RESTRICT,
    FOREIGN KEY (assignment_id)
        REFERENCES worker_assignments(id) ON DELETE RESTRICT,
    FOREIGN KEY (observation_id)
        REFERENCES capacity_observations(id) ON DELETE RESTRICT,
    FOREIGN KEY (reverses_event_id)
        REFERENCES capacity_accounting_events(id) ON DELETE RESTRICT,

    CHECK (
        delta_reserved_amount != 0 OR
        delta_consumed_amount != 0 OR
        delta_committed_amount != 0 OR
        delta_released_amount != 0 OR
        delta_overage_amount != 0
    ),
    CHECK (
        delta_reserved_amount BETWEEN -9007199254740991 AND 9007199254740991 AND
        delta_consumed_amount BETWEEN -9007199254740991 AND 9007199254740991 AND
        delta_committed_amount BETWEEN -9007199254740991 AND 9007199254740991 AND
        delta_released_amount BETWEEN -9007199254740991 AND 9007199254740991 AND
        delta_overage_amount BETWEEN -9007199254740991 AND 9007199254740991
    ),
    CHECK (
        (reservation_item_id IS NOT NULL AND reservation_id IS NOT NULL)
        OR
        (
            reservation_item_id IS NULL AND
            delta_released_amount = 0 AND
            delta_overage_amount = 0
        )
    ),
    CHECK (
        event_type != 'reconciliation_adjustment'
        OR (reason_code IS NOT NULL AND length(reason_code) > 0)
    ),
    CHECK (
        reverses_event_id IS NULL
        OR event_type = 'reconciliation_adjustment'
    )
) STRICT;

CREATE INDEX idx_capacity_accounting_events_pool_time
    ON capacity_accounting_events(capacity_pool_id, recorded_at);

CREATE INDEX idx_capacity_accounting_events_assignment_time
    ON capacity_accounting_events(assignment_id, recorded_at);

CREATE INDEX idx_capacity_accounting_events_item_time
    ON capacity_accounting_events(reservation_item_id, recorded_at)
    WHERE reservation_item_id IS NOT NULL;

CREATE TRIGGER trg_capacity_accounting_events_validate_insert
BEFORE INSERT ON capacity_accounting_events
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM capacity_pools p
            WHERE p.id = NEW.capacity_pool_id
              AND p.accounting_mode = NEW.accounting_mode
              AND p.unit = NEW.unit
        )
        THEN RAISE(ABORT, 'capacity_event_pool_contract_mismatch')
    END;

    SELECT CASE
        WHEN NEW.reservation_item_id IS NOT NULL
         AND NOT EXISTS (
            SELECT 1
            FROM capacity_reservation_items i
            JOIN capacity_reservations r ON r.id = i.reservation_id
            WHERE i.id = NEW.reservation_item_id
              AND i.reservation_id = NEW.reservation_id
              AND i.capacity_pool_id = NEW.capacity_pool_id
              AND r.assignment_id = NEW.assignment_id
         )
        THEN RAISE(ABORT, 'capacity_event_item_scope_mismatch')
    END;

    SELECT CASE
        WHEN NEW.observation_id IS NOT NULL
         AND NOT EXISTS (
            SELECT 1 FROM capacity_observations o
            WHERE o.id = NEW.observation_id
              AND o.capacity_pool_id = NEW.capacity_pool_id
              AND o.assignment_id = NEW.assignment_id
              AND o.observation_purpose = 'capacity_accounting'
        )
        THEN RAISE(ABORT, 'capacity_event_observation_scope_mismatch')
    END;

    SELECT CASE
        WHEN NEW.event_type IN ('reserve', 'commit', 'consume', 'release', 'late_adjustment')
         AND NEW.assignment_id IS NULL
        THEN RAISE(ABORT, 'assignment_required_for_reservation_event')
    END;

    SELECT CASE
        WHEN NEW.event_type IN ('consume', 'late_adjustment')
         AND (
            NEW.accounting_mode != 'measured'
            OR NEW.observation_id IS NULL
            OR NEW.reservation_item_id IS NULL
         )
        THEN RAISE(ABORT, 'measured_consumption_requires_item_observation')
    END;

    SELECT CASE
        WHEN NEW.event_type = 'reserve'
         AND (
            NEW.reservation_item_id IS NULL
            OR NEW.delta_reserved_amount <= 0
            OR NEW.delta_consumed_amount != 0
            OR NEW.delta_committed_amount != 0
            OR NEW.delta_released_amount != 0
            OR NEW.delta_overage_amount != 0
         )
        THEN RAISE(ABORT, 'invalid_reserve_event_vector')
    END;

    SELECT CASE
        WHEN NEW.event_type = 'commit'
         AND (
            NEW.accounting_mode != 'commitment'
            OR NEW.reservation_item_id IS NULL
            OR NEW.delta_reserved_amount >= 0
            OR NEW.delta_committed_amount <= 0
            OR NEW.delta_consumed_amount != 0
            OR NEW.delta_released_amount != 0
            OR NEW.delta_overage_amount != 0
         )
        THEN RAISE(ABORT, 'invalid_commit_event_vector')
    END;

    SELECT CASE
        WHEN NEW.event_type = 'consume'
         AND (
            NEW.accounting_mode != 'measured'
            OR NEW.delta_consumed_amount <= 0
            OR NEW.delta_reserved_amount > 0
            OR NEW.delta_committed_amount != 0
            OR NEW.delta_released_amount != 0
            OR NEW.delta_overage_amount < 0
         )
        THEN RAISE(ABORT, 'invalid_consume_event_vector')
    END;

    SELECT CASE
        WHEN NEW.event_type = 'late_adjustment'
         AND (
            NEW.delta_consumed_amount <= 0
            OR NEW.delta_reserved_amount != 0
            OR NEW.delta_committed_amount != 0
            OR NEW.delta_released_amount != 0
            OR NEW.delta_overage_amount != NEW.delta_consumed_amount
         )
        THEN RAISE(ABORT, 'invalid_late_adjustment_vector')
    END;

    SELECT CASE
        WHEN NEW.event_type = 'release'
         AND (
            NEW.reservation_item_id IS NULL
            OR NEW.delta_released_amount <= 0
            OR NEW.delta_consumed_amount != 0
            OR NEW.delta_overage_amount != 0
            OR (
                NEW.accounting_mode = 'measured'
                AND (
                    NEW.delta_reserved_amount >= 0
                    OR NEW.delta_committed_amount != 0
                )
            )
            OR (
                NEW.accounting_mode = 'commitment'
                AND (
                    NEW.delta_committed_amount >= 0
                    OR NEW.delta_reserved_amount != 0
                )
            )
         )
        THEN RAISE(ABORT, 'invalid_release_event_vector')
    END;

    SELECT CASE
        WHEN NEW.accounting_mode = 'measured'
         AND NEW.delta_committed_amount != 0
        THEN RAISE(ABORT, 'measured_pool_cannot_change_committed')
    END;

    SELECT CASE
        WHEN NEW.accounting_mode = 'commitment'
         AND NEW.delta_consumed_amount != 0
        THEN RAISE(ABORT, 'commitment_pool_cannot_change_consumed')
    END;

    SELECT CASE
        WHEN NEW.event_type = 'reconciliation_adjustment'
         AND NEW.reservation_item_id IS NOT NULL
        THEN RAISE(ABORT, 'reconciliation_must_not_rewrite_item_history')
    END;

    -- Reservation must start from a zeroed Item and reserve its exact request.
    SELECT CASE
        WHEN NEW.event_type = 'reserve'
         AND NOT EXISTS (
            SELECT 1 FROM capacity_reservation_items i
            WHERE i.id = NEW.reservation_item_id
              AND i.requested_amount = NEW.delta_reserved_amount
              AND i.reserved_remaining_amount = 0
              AND i.committed_remaining_amount = 0
              AND i.consumed_amount = 0
              AND i.released_amount = 0
              AND i.overage_amount = 0
         )
        THEN RAISE(ABORT, 'reserve_must_match_fresh_item_request')
    END;

    -- Commitment transfers exactly the same amount from a reserved Item.
    SELECT CASE
        WHEN NEW.event_type = 'commit'
         AND NOT EXISTS (
            SELECT 1
            FROM capacity_reservation_items i
            JOIN capacity_reservations r ON r.id = i.reservation_id
            WHERE i.id = NEW.reservation_item_id
              AND i.item_state = 'reserved'
              AND r.status = 'pending'
              AND i.reserved_remaining_amount >= -NEW.delta_reserved_amount
              AND NEW.delta_committed_amount = -NEW.delta_reserved_amount
         )
        THEN RAISE(ABORT, 'commit_exceeds_reserved_or_invalid_state')
    END;

    -- Measured consumption is accepted only while the Reservation is committed
    -- and the Item is still in its measured lifecycle.
    SELECT CASE
        WHEN NEW.event_type = 'consume'
         AND NOT EXISTS (
            SELECT 1
            FROM capacity_reservation_items i
            JOIN capacity_reservations r ON r.id = i.reservation_id
            WHERE i.id = NEW.reservation_item_id
              AND i.item_state IN ('reserved', 'awaiting_measurement')
              AND r.status = 'committed'
              AND NEW.delta_reserved_amount =
                  -MIN(NEW.delta_consumed_amount, i.reserved_remaining_amount)
              AND NEW.delta_overage_amount =
                  MAX(0, NEW.delta_consumed_amount - i.reserved_remaining_amount)
         )
        THEN RAISE(ABORT, 'consume_vector_or_item_state_invalid')
    END;

    -- A measured release frees only the remaining reserved amount.
    SELECT CASE
        WHEN NEW.event_type = 'release'
         AND NEW.accounting_mode = 'measured'
         AND NOT EXISTS (
            SELECT 1
            FROM capacity_reservation_items i
            JOIN capacity_reservations r ON r.id = i.reservation_id
            WHERE i.id = NEW.reservation_item_id
              AND i.item_state IN ('reserved', 'awaiting_measurement')
              AND r.status IN ('pending', 'committed')
              AND NEW.observation_id IS NOT NULL
              AND i.release_observation_id = NEW.observation_id
              AND i.reserved_remaining_amount >= -NEW.delta_reserved_amount
              AND NEW.delta_released_amount = -NEW.delta_reserved_amount
         )
        THEN RAISE(ABORT, 'measured_release_exceeds_remaining_or_invalid_state')
    END;

    -- A commitment release frees only the remaining committed amount.
    SELECT CASE
        WHEN NEW.event_type = 'release'
         AND NEW.accounting_mode = 'commitment'
         AND NOT EXISTS (
            SELECT 1
            FROM capacity_reservation_items i
            JOIN capacity_reservations r ON r.id = i.reservation_id
            WHERE i.id = NEW.reservation_item_id
              AND i.item_state = 'committed'
              AND r.status IN ('pending', 'committed')
              AND i.committed_remaining_amount >= -NEW.delta_committed_amount
              AND NEW.delta_released_amount = -NEW.delta_committed_amount
         )
        THEN RAISE(ABORT, 'commitment_release_exceeds_remaining_or_invalid_state')
    END;

    -- Late usage is historical overage only; the old Item must stay terminal.
    SELECT CASE
        WHEN NEW.event_type = 'late_adjustment'
         AND NOT EXISTS (
            SELECT 1
            FROM capacity_reservation_items i
            JOIN capacity_reservations r ON r.id = i.reservation_id
            WHERE i.id = NEW.reservation_item_id
              AND i.item_state = 'released'
              AND r.status IN ('released', 'expired', 'failed')
         )
        THEN RAISE(ABORT, 'late_adjustment_requires_terminal_released_item')
    END;

    -- Validate the post-event Item projection and conservation equation.
    SELECT CASE
        WHEN NEW.reservation_item_id IS NOT NULL
         AND NOT EXISTS (
            SELECT 1 FROM capacity_reservation_items i
            WHERE i.id = NEW.reservation_item_id
              AND i.reserved_remaining_amount + NEW.delta_reserved_amount >= 0
              AND i.committed_remaining_amount + NEW.delta_committed_amount >= 0
              AND i.consumed_amount + NEW.delta_consumed_amount >= 0
              AND i.released_amount + NEW.delta_released_amount >= 0
              AND i.overage_amount + NEW.delta_overage_amount >= 0
              AND i.requested_amount =
                  (i.reserved_remaining_amount + NEW.delta_reserved_amount)
                + (i.committed_remaining_amount + NEW.delta_committed_amount)
                + ((i.consumed_amount + NEW.delta_consumed_amount)
                   - (i.overage_amount + NEW.delta_overage_amount))
                + (i.released_amount + NEW.delta_released_amount)
         )
        THEN RAISE(ABORT, 'reservation_item_conservation_violation')
    END;
END;

CREATE TRIGGER trg_capacity_accounting_events_apply_projection
AFTER INSERT ON capacity_accounting_events
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM capacity_pools p
            WHERE p.id = NEW.capacity_pool_id
              AND p.reserved_amount + NEW.delta_reserved_amount >= 0
              AND p.consumed_amount + NEW.delta_consumed_amount >= 0
              AND p.committed_amount + NEW.delta_committed_amount >= 0
        )
        THEN RAISE(ABORT, 'capacity_pool_projection_would_be_negative')
    END;

    UPDATE capacity_pools
       SET reserved_amount = reserved_amount + NEW.delta_reserved_amount,
           consumed_amount = consumed_amount + NEW.delta_consumed_amount,
           committed_amount = committed_amount + NEW.delta_committed_amount,
           version = version + 1,
           updated_at = NEW.recorded_at,
           is_over_capacity = CASE
               WHEN operational_limit IS NULL THEN 0
               WHEN (
                   CASE accounting_mode
                       WHEN 'measured' THEN
                           consumed_amount + NEW.delta_consumed_amount
                           + reserved_amount + NEW.delta_reserved_amount
                       WHEN 'commitment' THEN
                           committed_amount + NEW.delta_committed_amount
                           + reserved_amount + NEW.delta_reserved_amount
                   END
               ) > operational_limit THEN 1
               ELSE 0
           END
     WHERE id = NEW.capacity_pool_id;

    UPDATE capacity_reservation_items
       SET reserved_remaining_amount =
               reserved_remaining_amount + NEW.delta_reserved_amount,
           consumed_amount =
               consumed_amount + NEW.delta_consumed_amount,
           committed_remaining_amount =
               committed_remaining_amount + NEW.delta_committed_amount,
           released_amount =
               released_amount + NEW.delta_released_amount,
           overage_amount =
               overage_amount + NEW.delta_overage_amount,
           item_state = CASE NEW.event_type
               WHEN 'reserve' THEN 'reserved'
               WHEN 'commit' THEN 'committed'
               WHEN 'consume' THEN 'awaiting_measurement'
               WHEN 'release' THEN 'released'
               ELSE item_state
           END,
           transition_at = NEW.recorded_at
     WHERE id = NEW.reservation_item_id;
END;

CREATE TRIGGER trg_capacity_accounting_events_no_update
BEFORE UPDATE ON capacity_accounting_events
BEGIN
    SELECT RAISE(ABORT, 'capacity_accounting_events_are_immutable');
END;

CREATE TRIGGER trg_capacity_accounting_events_no_delete
BEFORE DELETE ON capacity_accounting_events
BEGIN
    SELECT RAISE(ABORT, 'capacity_accounting_events_are_immutable');
END;


-- New capacity reservations must have known headroom and a pending Reservation.
CREATE TRIGGER trg_capacity_accounting_reserve_capacity_guard
BEFORE INSERT ON capacity_accounting_events
WHEN NEW.event_type = 'reserve'
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
        FROM capacity_pools p
        JOIN capacity_reservations r ON r.id = NEW.reservation_id
        JOIN worker_assignments a ON a.id = r.assignment_id
        JOIN workers w ON w.id = a.worker_id AND w.account_id = a.account_id
        WHERE p.id = NEW.capacity_pool_id
          AND w.status = 'active'
          AND r.status = 'pending'
          AND a.status IN ('provisioning', 'active')
          AND p.operational_limit IS NOT NULL
          AND p.is_over_capacity = 0
          AND (
            CASE p.accounting_mode
              WHEN 'measured' THEN p.consumed_amount + p.reserved_amount
              WHEN 'commitment' THEN p.committed_amount + p.reserved_amount
            END
          ) <= p.operational_limit - NEW.delta_reserved_amount
    ) THEN RAISE(ABORT, 'capacity_pool_unknown_or_insufficient_headroom') END;
END;

CREATE TRIGGER trg_capacity_pool_recalculate_over_capacity
AFTER UPDATE OF operational_limit ON capacity_pools
WHEN OLD.operational_limit IS NOT NEW.operational_limit
BEGIN
    UPDATE capacity_pools
       SET is_over_capacity = CASE
           WHEN NEW.operational_limit IS NULL THEN 0
           WHEN (
             CASE NEW.accounting_mode
               WHEN 'measured' THEN NEW.consumed_amount + NEW.reserved_amount
               WHEN 'commitment' THEN NEW.committed_amount + NEW.reserved_amount
             END
           ) > NEW.operational_limit THEN 1
           ELSE 0
       END
     WHERE id = NEW.id;
END;


-- Reservation lifecycle is monotonic; terminal states cannot be reopened.
CREATE TRIGGER trg_capacity_reservations_valid_transition
BEFORE UPDATE OF status ON capacity_reservations
WHEN OLD.status != NEW.status
BEGIN
    SELECT CASE WHEN NOT (
        (OLD.status = 'pending' AND NEW.status IN ('committed','released','expired','failed')) OR
        (OLD.status = 'committed' AND NEW.status IN ('released','expired','failed'))
    ) THEN RAISE(ABORT, 'invalid_capacity_reservation_transition') END;
END;

CREATE TRIGGER trg_capacity_reservations_identity_immutable
BEFORE UPDATE OF operation_type, subscription_id, assignment_id, decision_id
ON capacity_reservations
WHEN OLD.operation_type != NEW.operation_type
  OR OLD.subscription_id != NEW.subscription_id
  OR OLD.assignment_id != NEW.assignment_id
  OR OLD.decision_id IS NOT NEW.decision_id
BEGIN
    SELECT RAISE(ABORT, 'capacity_reservation_identity_is_immutable');
END;

-- Every projection must remain inside JavaScript's safe integer range.
CREATE TRIGGER trg_capacity_accounting_event_overflow_guard
BEFORE INSERT ON capacity_accounting_events
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM capacity_pools p
        WHERE p.id = NEW.capacity_pool_id
          AND (NEW.delta_reserved_amount <= 0 OR
               p.reserved_amount <= 9007199254740991 - NEW.delta_reserved_amount)
          AND (NEW.delta_consumed_amount <= 0 OR
               p.consumed_amount <= 9007199254740991 - NEW.delta_consumed_amount)
          AND (NEW.delta_committed_amount <= 0 OR
               p.committed_amount <= 9007199254740991 - NEW.delta_committed_amount)
    ) THEN RAISE(ABORT, 'capacity_pool_projection_safe_integer_overflow') END;

    SELECT CASE WHEN NEW.reservation_item_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM capacity_reservation_items i
        WHERE i.id = NEW.reservation_item_id
          AND (NEW.delta_reserved_amount <= 0 OR
               i.reserved_remaining_amount <= 9007199254740991 - NEW.delta_reserved_amount)
          AND (NEW.delta_consumed_amount <= 0 OR
               i.consumed_amount <= 9007199254740991 - NEW.delta_consumed_amount)
          AND (NEW.delta_committed_amount <= 0 OR
               i.committed_remaining_amount <= 9007199254740991 - NEW.delta_committed_amount)
          AND (NEW.delta_released_amount <= 0 OR
               i.released_amount <= 9007199254740991 - NEW.delta_released_amount)
          AND (NEW.delta_overage_amount <= 0 OR
               i.overage_amount <= 9007199254740991 - NEW.delta_overage_amount)
    ) THEN RAISE(ABORT, 'capacity_item_projection_safe_integer_overflow') END;
END;

-- A reversal is permitted only as the exact inverse vector of one prior event.
CREATE TRIGGER trg_capacity_accounting_event_exact_reversal
BEFORE INSERT ON capacity_accounting_events
WHEN NEW.event_type = 'reconciliation_adjustment'
 AND NEW.reverses_event_id IS NOT NULL
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM capacity_accounting_events prior
        WHERE prior.id = NEW.reverses_event_id
          AND prior.reverses_event_id IS NULL
          AND prior.capacity_pool_id = NEW.capacity_pool_id
          AND prior.accounting_mode = NEW.accounting_mode
          AND prior.unit = NEW.unit
          AND prior.assignment_id IS NEW.assignment_id
          AND prior.reservation_id IS NEW.reservation_id
          AND prior.reservation_item_id IS NULL
          AND NEW.reservation_item_id IS NULL
          AND NEW.delta_reserved_amount = -prior.delta_reserved_amount
          AND NEW.delta_consumed_amount = -prior.delta_consumed_amount
          AND NEW.delta_committed_amount = -prior.delta_committed_amount
          AND NEW.delta_released_amount = -prior.delta_released_amount
          AND NEW.delta_overage_amount = -prior.delta_overage_amount
          AND NEW.reason_code IS NOT NULL
          AND length(NEW.reason_code) > 0
    ) THEN RAISE(ABORT, 'reconciliation_reversal_must_be_exact_inverse') END;
END;

-- BLOCKERS BEFORE EXECUTABLE MIGRATION:
-- 1. Confirm all referenced table/column names and parent UNIQUE keys.
-- 2. Test source, epoch, stream and sequence provenance against ingestion code.
-- 3. Complete reversal/reconciliation workflow and audit linkage.
-- 4. Test concurrent reservations on a disposable SQLite/D1 database.
-- 5. Validate this subset against the final commerce, identity and usage schema.
-- 6. Run D1-specific compatibility and migration/restore tests.


-- === Financial ledger and wallet domain (integrated) ===

-- VIRAN Financial Ledger Schema
-- DRAFT ONLY. NOT A MIGRATION. Depends on the existing users(id) table.
-- Integer IRR only; timestamps are UTC Unix milliseconds.
-- Apply only to a disposable SQLite database until D1-specific tests pass.

CREATE TABLE ledger_accounts (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    account_type TEXT NOT NULL CHECK (
        account_type IN ('asset','liability','income','expense','clearing')
    ),
    owner_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
    currency_code TEXT NOT NULL CHECK (currency_code = 'IRR'),
    system_code TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
    created_at INTEGER NOT NULL,
    CHECK (
        (owner_user_id IS NOT NULL AND system_code IS NULL AND account_type = 'liability')
        OR
        (owner_user_id IS NULL AND system_code IS NOT NULL)
    ),
    UNIQUE(id, owner_user_id, currency_code)
) STRICT;

CREATE TABLE wallets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    ledger_account_id TEXT NOT NULL UNIQUE,
    currency_code TEXT NOT NULL CHECK (currency_code = 'IRR'),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','frozen','closed')),
    cached_balance_irr INTEGER NOT NULL DEFAULT 0
        CHECK (cached_balance_irr >= 0 AND cached_balance_irr <= 9007199254740991),
    version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(user_id, currency_code),
    UNIQUE(id, user_id),
    FOREIGN KEY(ledger_account_id, user_id, currency_code)
        REFERENCES ledger_accounts(id, owner_user_id, currency_code) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_wallets_user_status ON wallets(user_id, status);

CREATE TRIGGER trg_wallet_identity_immutable
BEFORE UPDATE OF id, user_id, ledger_account_id, currency_code ON wallets
WHEN OLD.id != NEW.id
  OR OLD.user_id != NEW.user_id
  OR OLD.ledger_account_id != NEW.ledger_account_id
  OR OLD.currency_code != NEW.currency_code
BEGIN
    SELECT RAISE(ABORT, 'wallet_identity_is_immutable');
END;

CREATE TABLE ledger_transactions (
    id TEXT PRIMARY KEY,
    transaction_type TEXT NOT NULL CHECK (transaction_type IN (
        'deposit_credit','wallet_adjustment','purchase_debit',
        'refund_credit','reversal','opening_balance'
    )),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','void')),
    currency_code TEXT NOT NULL CHECK (currency_code = 'IRR'),
    reference_type TEXT,
    reference_id TEXT,
    idempotency_key TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL,
    reversal_of_transaction_id TEXT UNIQUE
        REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('customer','admin','system')),
    reason TEXT,
    created_at INTEGER NOT NULL,
    posted_at INTEGER,
    CHECK (
        (status = 'posted' AND posted_at IS NOT NULL)
        OR (status != 'posted' AND posted_at IS NULL)
    ),
    CHECK (
        (transaction_type = 'reversal' AND reversal_of_transaction_id IS NOT NULL
          AND length(COALESCE(reason,'')) > 0)
        OR
        (transaction_type != 'reversal' AND reversal_of_transaction_id IS NULL)
    ),
    CHECK (
        (reference_type IS NULL AND reference_id IS NULL)
        OR (reference_type IS NOT NULL AND reference_id IS NOT NULL)
    )
) STRICT;
CREATE INDEX idx_ledger_transactions_reference
    ON ledger_transactions(reference_type, reference_id, transaction_type);
CREATE INDEX idx_ledger_transactions_posted
    ON ledger_transactions(status, posted_at);

CREATE UNIQUE INDEX uq_deposit_credit_reference
    ON ledger_transactions(reference_type, reference_id)
    WHERE transaction_type = 'deposit_credit';

CREATE TRIGGER trg_ledger_transactions_insert_draft_only
BEFORE INSERT ON ledger_transactions
WHEN NEW.status != 'draft' OR NEW.posted_at IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'ledger_transactions_must_start_as_draft');
END;

CREATE TABLE deposit_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
    amount_irr INTEGER NOT NULL CHECK (amount_irr > 0 AND amount_irr <= 9007199254740991),
    currency_code TEXT NOT NULL CHECK (currency_code = 'IRR'),
    status TEXT NOT NULL CHECK (
        status IN ('submitted','under_review','approved','rejected','cancelled')
    ),
    payment_method TEXT NOT NULL DEFAULT 'bank_transfer'
        CHECK (payment_method = 'bank_transfer'),
    receipt_file_id TEXT,
    customer_note TEXT,
    reviewed_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
    reviewed_at INTEGER,
    rejection_reason TEXT,
    ledger_transaction_id TEXT UNIQUE
        REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY(wallet_id, user_id) REFERENCES wallets(id, user_id) ON DELETE RESTRICT,
    CHECK (
        (status = 'approved' AND ledger_transaction_id IS NOT NULL
          AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)
        OR
        (status != 'approved' AND ledger_transaction_id IS NULL)
    )
) STRICT;
CREATE INDEX idx_deposit_requests_user_created
    ON deposit_requests(user_id, created_at);
CREATE INDEX idx_deposit_requests_status_created
    ON deposit_requests(status, created_at);

CREATE TABLE ledger_entries (
    id TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL
        REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    account_id TEXT NOT NULL REFERENCES ledger_accounts(id) ON DELETE RESTRICT,
    side TEXT NOT NULL CHECK (side IN ('debit','credit')),
    amount_irr INTEGER NOT NULL
        CHECK (amount_irr > 0 AND amount_irr <= 9007199254740991),
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_ledger_entries_transaction ON ledger_entries(transaction_id);
CREATE INDEX idx_ledger_entries_account_created ON ledger_entries(account_id, created_at);

CREATE TABLE financial_adjustments (
    id TEXT PRIMARY KEY,
    wallet_id TEXT NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
    amount_irr INTEGER NOT NULL CHECK (amount_irr > 0 AND amount_irr <= 9007199254740991),
    direction TEXT NOT NULL CHECK (direction IN ('credit','debit')),
    reason_code TEXT NOT NULL,
    reason_text TEXT NOT NULL CHECK (length(trim(reason_text)) > 0),
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    ledger_transaction_id TEXT NOT NULL UNIQUE
        REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_financial_adjustments_wallet_created
    ON financial_adjustments(wallet_id, created_at);

CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    reason TEXT,
    metadata_json TEXT CHECK (metadata_json IS NULL OR json_valid(metadata_json)),
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX idx_audit_logs_target_created
    ON audit_logs(target_type, target_id, created_at);
CREATE INDEX idx_audit_logs_actor_created
    ON audit_logs(actor_user_id, created_at);

-- Entries can only be added while their transaction is a draft.
CREATE TRIGGER trg_ledger_entries_insert_only_draft
BEFORE INSERT ON ledger_entries
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM ledger_transactions
        WHERE id = NEW.transaction_id AND status = 'draft'
    ) THEN RAISE(ABORT, 'ledger_entries_require_draft_transaction') END;
END;

CREATE TRIGGER trg_ledger_entries_no_update_after_post
BEFORE UPDATE ON ledger_entries
WHEN EXISTS (
    SELECT 1 FROM ledger_transactions
    WHERE id = OLD.transaction_id AND status = 'posted'
)
BEGIN
    SELECT RAISE(ABORT, 'posted_ledger_entries_are_immutable');
END;

CREATE TRIGGER trg_ledger_entries_no_delete_after_post
BEFORE DELETE ON ledger_entries
WHEN EXISTS (
    SELECT 1 FROM ledger_transactions
    WHERE id = OLD.transaction_id AND status = 'posted'
)
BEGIN
    SELECT RAISE(ABORT, 'posted_ledger_entries_are_immutable');
END;

-- A draft may be posted exactly once. Posting validates balance, currency,
-- wallet solvency, deposit state and exact reversal semantics before commit.
CREATE TRIGGER trg_ledger_transaction_validate_post
BEFORE UPDATE OF status ON ledger_transactions
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
    SELECT CASE WHEN (
        SELECT COUNT(*) FROM ledger_entries WHERE transaction_id = NEW.id
    ) < 2 THEN RAISE(ABORT, 'posted_transaction_requires_two_entries') END;

    SELECT CASE WHEN
        (SELECT COALESCE(SUM(CASE WHEN side='debit' THEN amount_irr ELSE 0 END),0)
           FROM ledger_entries WHERE transaction_id = NEW.id)
        !=
        (SELECT COALESCE(SUM(CASE WHEN side='credit' THEN amount_irr ELSE 0 END),0)
           FROM ledger_entries WHERE transaction_id = NEW.id)
    THEN RAISE(ABORT, 'ledger_transaction_unbalanced') END;

    SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM ledger_entries e
        JOIN ledger_accounts a ON a.id = e.account_id
        WHERE e.transaction_id = NEW.id
          AND (a.currency_code != NEW.currency_code OR a.status != 'active')
    ) THEN RAISE(ABORT, 'ledger_entry_currency_or_account_invalid') END;

    -- A wallet liability account increases on credit and decreases on debit.
    SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM wallets w
        JOIN (
            SELECT e.account_id,
                   SUM(CASE WHEN e.side='credit' THEN e.amount_irr ELSE -e.amount_irr END) AS delta
            FROM ledger_entries e
            WHERE e.transaction_id = NEW.id
            GROUP BY e.account_id
        ) x ON x.account_id = w.ledger_account_id
        WHERE w.status != 'active'
           OR w.cached_balance_irr + x.delta < 0
           OR w.cached_balance_irr + x.delta > 9007199254740991
    ) THEN RAISE(ABORT, 'wallet_frozen_insufficient_or_overflow') END;

    SELECT CASE WHEN NEW.transaction_type = 'deposit_credit' AND (
        NOT EXISTS (
            SELECT 1
            FROM deposit_requests d
            JOIN wallets w ON w.id = d.wallet_id
            WHERE d.id = NEW.reference_id
              AND NEW.reference_type = 'deposit_request'
              AND d.status = 'under_review'
              AND d.reviewed_by = NEW.actor_user_id
              AND d.reviewed_at IS NOT NULL
              AND NEW.actor_type = 'admin'
              AND NEW.actor_user_id IS NOT NULL
              AND d.currency_code = NEW.currency_code
              AND (
                  SELECT COALESCE(SUM(
                      CASE e.side WHEN 'credit' THEN e.amount_irr ELSE -e.amount_irr END
                  ),0)
                  FROM ledger_entries e
                  WHERE e.transaction_id = NEW.id
                    AND e.account_id = w.ledger_account_id
              ) = d.amount_irr
              AND NOT EXISTS (
                  SELECT 1 FROM ledger_entries e
                  WHERE e.transaction_id = NEW.id
                    AND e.account_id = w.ledger_account_id
                    AND e.side != 'credit'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM ledger_entries e
                  JOIN wallets other_wallet ON other_wallet.ledger_account_id = e.account_id
                  WHERE e.transaction_id = NEW.id
                    AND other_wallet.id != w.id
              )
        )
    ) THEN RAISE(ABORT, 'deposit_credit_requires_exact_matching_wallet_delta') END;

    SELECT CASE WHEN NEW.transaction_type = 'wallet_adjustment' AND (
        NEW.actor_type != 'admin'
        OR NEW.actor_user_id IS NULL
        OR length(trim(COALESCE(NEW.reason,''))) = 0
        OR NOT EXISTS (
            SELECT 1 FROM financial_adjustments f
            JOIN wallets w ON w.id = f.wallet_id
            WHERE f.ledger_transaction_id = NEW.id
              AND NEW.reference_type = 'financial_adjustment'
              AND NEW.reference_id = f.id
              AND f.created_by = NEW.actor_user_id
              AND (
                  SELECT COALESCE(SUM(
                      CASE e.side WHEN 'credit' THEN e.amount_irr ELSE -e.amount_irr END
                  ),0)
                  FROM ledger_entries e
                  WHERE e.transaction_id = NEW.id
                    AND e.account_id = w.ledger_account_id
              ) = CASE f.direction WHEN 'credit' THEN f.amount_irr ELSE -f.amount_irr END
              AND NOT EXISTS (
                  SELECT 1 FROM ledger_entries e
                  WHERE e.transaction_id = NEW.id
                    AND e.account_id = w.ledger_account_id
                    AND e.side != CASE f.direction WHEN 'credit' THEN 'credit' ELSE 'debit' END
              )
        )
    ) THEN RAISE(ABORT, 'wallet_adjustment_requires_exact_audited_wallet_delta') END;

    -- Purchase must debit exactly the order owner's wallet, once, for the exact total.
    SELECT CASE WHEN NEW.transaction_type = 'purchase_debit' AND NOT EXISTS (
        SELECT 1
        FROM orders o
        JOIN wallets w ON w.user_id = o.customer_user_id
        WHERE o.id = NEW.reference_id
          AND NEW.reference_type = 'order'
          AND o.status = 'pending_payment'
          AND o.currency_code = NEW.currency_code
          AND NEW.actor_type = 'customer'
          AND NEW.actor_user_id = o.customer_user_id
          AND w.status = 'active'
          AND (
              SELECT COALESCE(SUM(CASE e.side WHEN 'debit' THEN -e.amount_irr ELSE e.amount_irr END),0)
              FROM ledger_entries e
              WHERE e.transaction_id = NEW.id AND e.account_id = w.ledger_account_id
          ) = o.total_irr * -1
          AND NOT EXISTS (
              SELECT 1 FROM ledger_entries e
              WHERE e.transaction_id = NEW.id
                AND e.account_id = w.ledger_account_id AND e.side != 'debit'
          )
          AND NOT EXISTS (
              SELECT 1 FROM ledger_entries e
              JOIN wallets other_wallet ON other_wallet.ledger_account_id = e.account_id
              WHERE e.transaction_id = NEW.id AND other_wallet.id != w.id
          )
    ) THEN RAISE(ABORT, 'purchase_debit_must_exactly_match_order_wallet') END;

    -- Refund must credit the original customer wallet for the full purchase amount.
    SELECT CASE WHEN NEW.transaction_type = 'refund_credit' AND NOT EXISTS (
        SELECT 1
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        JOIN ledger_transactions original
          ON original.id = r.original_purchase_transaction_id
        JOIN wallets w ON w.user_id = o.customer_user_id
        WHERE r.id = NEW.reference_id
          AND NEW.reference_type = 'refund'
          AND r.status = 'approved'
          AND r.refund_transaction_id IS NULL
          AND original.status = 'posted'
          AND original.transaction_type = 'purchase_debit'
          AND original.reference_type = 'order'
          AND original.reference_id = o.id
          AND NOT EXISTS (
              SELECT 1 FROM ledger_transactions reversal
              WHERE reversal.reversal_of_transaction_id = original.id
                AND reversal.status = 'posted'
          )
          AND r.amount_irr = o.total_irr
          AND r.amount_irr = (
              SELECT COALESCE(SUM(e.amount_irr),0)
              FROM ledger_entries e
              WHERE e.transaction_id = original.id
                AND e.account_id = w.ledger_account_id AND e.side = 'debit'
          )
          AND w.status IN ('active','frozen')
          AND (
              SELECT COALESCE(SUM(CASE e.side WHEN 'credit' THEN e.amount_irr ELSE -e.amount_irr END),0)
              FROM ledger_entries e
              WHERE e.transaction_id = NEW.id AND e.account_id = w.ledger_account_id
          ) = r.amount_irr
          AND NOT EXISTS (
              SELECT 1 FROM ledger_entries e
              WHERE e.transaction_id = NEW.id
                AND e.account_id = w.ledger_account_id AND e.side != 'credit'
          )
          AND NOT EXISTS (
              SELECT 1 FROM ledger_entries e
              JOIN wallets other_wallet ON other_wallet.ledger_account_id = e.account_id
              WHERE e.transaction_id = NEW.id AND other_wallet.id != w.id
          )
          AND NEW.actor_type = 'system'
          AND NEW.actor_user_id IS NULL
    ) THEN RAISE(ABORT, 'refund_credit_must_exactly_match_verified_refund') END;

    SELECT CASE WHEN NEW.transaction_type = 'reversal' AND NOT EXISTS (
        SELECT 1 FROM ledger_transactions original
        WHERE original.id = NEW.reversal_of_transaction_id
          AND original.status = 'posted'
          AND original.transaction_type != 'reversal'
          AND original.currency_code = NEW.currency_code
          AND NOT (
              original.transaction_type = 'purchase_debit'
              AND EXISTS (
                  SELECT 1 FROM refunds pending_refund
                  WHERE pending_refund.original_purchase_transaction_id = original.id
                    AND pending_refund.status IN ('approved','posted')
              )
          )
          AND NOT EXISTS (
              SELECT 1 FROM ledger_transactions prior
              WHERE prior.reversal_of_transaction_id = original.id
                AND prior.id != NEW.id
          )
    ) THEN RAISE(ABORT, 'reversal_requires_unreversed_posted_transaction') END;

    -- A reversal must be the exact opposite of the original account/side totals.
    SELECT CASE WHEN NEW.transaction_type = 'reversal' AND EXISTS (
        SELECT 1
        FROM (
            SELECT account_id FROM ledger_entries
             WHERE transaction_id = NEW.reversal_of_transaction_id
            UNION
            SELECT account_id FROM ledger_entries
             WHERE transaction_id = NEW.id
        ) accounts
        WHERE
          COALESCE((
            SELECT SUM(amount_irr) FROM ledger_entries
             WHERE transaction_id = NEW.reversal_of_transaction_id
               AND account_id = accounts.account_id AND side = 'debit'
          ),0)
          !=
          COALESCE((
            SELECT SUM(amount_irr) FROM ledger_entries
             WHERE transaction_id = NEW.id
               AND account_id = accounts.account_id AND side = 'credit'
          ),0)
          OR
          COALESCE((
            SELECT SUM(amount_irr) FROM ledger_entries
             WHERE transaction_id = NEW.reversal_of_transaction_id
               AND account_id = accounts.account_id AND side = 'credit'
          ),0)
          !=
          COALESCE((
            SELECT SUM(amount_irr) FROM ledger_entries
             WHERE transaction_id = NEW.id
               AND account_id = accounts.account_id AND side = 'debit'
          ),0)
    ) THEN RAISE(ABORT, 'reversal_must_exactly_reverse_original_entries') END;
END;

-- Transaction header becomes immutable after posting; the only allowed update
-- is the single draft -> posted transition with immutable identity/payload.
CREATE TRIGGER trg_ledger_transactions_update_guard
BEFORE UPDATE ON ledger_transactions
BEGIN
    SELECT CASE WHEN OLD.status != 'draft'
        OR NEW.status != 'posted'
        OR NEW.id != OLD.id
        OR NEW.transaction_type != OLD.transaction_type
        OR NEW.currency_code != OLD.currency_code
        OR NEW.reference_type IS NOT OLD.reference_type
        OR NEW.reference_id IS NOT OLD.reference_id
        OR NEW.idempotency_key != OLD.idempotency_key
        OR NEW.request_hash != OLD.request_hash
        OR NEW.reversal_of_transaction_id IS NOT OLD.reversal_of_transaction_id
        OR NEW.actor_user_id IS NOT OLD.actor_user_id
        OR NEW.actor_type != OLD.actor_type
        OR NEW.reason IS NOT OLD.reason
        OR NEW.created_at != OLD.created_at
        OR NEW.posted_at IS NULL
    THEN RAISE(ABORT, 'ledger_transaction_allows_only_one_post_transition') END;
END;

CREATE TRIGGER trg_ledger_transactions_no_delete_posted
BEFORE DELETE ON ledger_transactions
WHEN OLD.status = 'posted'
BEGIN
    SELECT RAISE(ABORT, 'posted_ledger_transactions_are_immutable');
END;

-- Projection update is derived only from a successfully posted ledger document.
CREATE TRIGGER trg_ledger_transaction_apply_wallet_projection
AFTER UPDATE OF status ON ledger_transactions
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
    UPDATE wallets
       SET cached_balance_irr = cached_balance_irr + (
           SELECT COALESCE(SUM(CASE WHEN e.side='credit' THEN e.amount_irr ELSE -e.amount_irr END),0)
           FROM ledger_entries e
           WHERE e.transaction_id = NEW.id
             AND e.account_id = wallets.ledger_account_id
       ),
           version = version + 1,
           updated_at = NEW.posted_at
     WHERE ledger_account_id IN (
         SELECT account_id FROM ledger_entries WHERE transaction_id = NEW.id
     );

    UPDATE deposit_requests
       SET status = 'approved',
           ledger_transaction_id = NEW.id,
           reviewed_by = NEW.actor_user_id,
           reviewed_at = NEW.posted_at,
           updated_at = NEW.posted_at
     WHERE NEW.transaction_type = 'deposit_credit'
       AND id = NEW.reference_id
       AND status = 'under_review';

    INSERT INTO audit_logs
        (id, actor_user_id, action, target_type, target_id, reason, metadata_json, created_at)
    VALUES
        ('audit-ledger-' || NEW.id, NEW.actor_user_id, 'financial.transaction.posted',
         'ledger_transaction', NEW.id, NEW.reason,
         json_object('transaction_type', NEW.transaction_type,
                     'currency_code', NEW.currency_code),
         NEW.posted_at);
END;

CREATE TRIGGER trg_deposit_request_insert_submitted_only
BEFORE INSERT ON deposit_requests
WHEN NEW.status != 'submitted' OR NEW.ledger_transaction_id IS NOT NULL
BEGIN
    SELECT RAISE(ABORT, 'deposit_request_must_start_submitted');
END;

CREATE TRIGGER trg_deposit_request_valid_transition
BEFORE UPDATE OF status ON deposit_requests
WHEN OLD.status != NEW.status
BEGIN
    SELECT CASE WHEN NOT (
        (OLD.status = 'submitted' AND NEW.status IN ('under_review','cancelled')) OR
        (OLD.status = 'under_review' AND NEW.status IN ('approved','rejected','cancelled'))
    ) THEN RAISE(ABORT, 'invalid_deposit_request_transition') END;

    SELECT CASE WHEN NEW.status = 'under_review'
        AND (NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL)
    THEN RAISE(ABORT, 'deposit_review_requires_reviewer_and_time') END;

    SELECT CASE WHEN NEW.status = 'approved'
        AND (NEW.ledger_transaction_id IS NULL OR NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL
          OR NOT EXISTS (
              SELECT 1 FROM ledger_transactions t
              WHERE t.id = NEW.ledger_transaction_id
                AND t.status = 'posted'
                AND t.transaction_type = 'deposit_credit'
                AND t.reference_type = 'deposit_request'
                AND t.reference_id = NEW.id
          ))
    THEN RAISE(ABORT, 'deposit_approval_requires_posted_ledger_transaction') END;
END;

CREATE TRIGGER trg_deposit_requests_no_delete
BEFORE DELETE ON deposit_requests
BEGIN
    SELECT RAISE(ABORT, 'deposit_request_history_is_immutable');
END;

CREATE TRIGGER trg_deposit_request_identity_immutable
BEFORE UPDATE OF user_id, wallet_id, amount_irr, currency_code, payment_method
ON deposit_requests
WHEN OLD.user_id != NEW.user_id
  OR OLD.wallet_id != NEW.wallet_id
  OR OLD.amount_irr != NEW.amount_irr
  OR OLD.currency_code != NEW.currency_code
  OR OLD.payment_method != NEW.payment_method
BEGIN
    SELECT RAISE(ABORT, 'deposit_request_financial_identity_is_immutable');
END;

CREATE TRIGGER trg_financial_adjustment_matches_wallet
BEFORE INSERT ON financial_adjustments
BEGIN
    SELECT CASE WHEN NOT EXISTS (
        SELECT 1
        FROM wallets w
        JOIN ledger_transactions t ON t.id = NEW.ledger_transaction_id
        WHERE w.id = NEW.wallet_id
          AND t.status = 'draft'
          AND t.transaction_type = 'wallet_adjustment'
          AND t.actor_user_id = NEW.created_by
          AND t.reference_type = 'financial_adjustment'
          AND t.reference_id = NEW.id
    ) THEN RAISE(ABORT, 'financial_adjustment_requires_matching_draft_transaction') END;
END;

CREATE TRIGGER trg_financial_adjustments_immutable
BEFORE UPDATE ON financial_adjustments
BEGIN
    SELECT RAISE(ABORT, 'financial_adjustments_are_immutable');
END;
CREATE TRIGGER trg_financial_adjustments_no_delete
BEFORE DELETE ON financial_adjustments
BEGIN
    SELECT RAISE(ABORT, 'financial_adjustments_are_immutable');
END;

CREATE TRIGGER trg_audit_logs_no_update
BEFORE UPDATE ON audit_logs
BEGIN
    SELECT RAISE(ABORT, 'audit_logs_are_immutable');
END;
CREATE TRIGGER trg_audit_logs_no_delete
BEFORE DELETE ON audit_logs
BEGIN
    SELECT RAISE(ABORT, 'audit_logs_are_immutable');
END;

-- Application contract:
-- 1. Create a draft transaction, insert >=2 balanced entries, then post it.
-- 2. Verify idempotency_key + request_hash on retries; same key/different hash is conflict.
-- 3. For wallet debit, posting trigger checks cached balance and updates projection atomically.
-- 4. For deposit, move request to under_review before posting deposit_credit; posting approves it.
-- 5. For manual adjustment, create draft transaction, entries and financial_adjustments row,
--    then post; use account IDs (not wallet IDs) in ledger_entries.
-- 6. Reconcile cached wallet balances against posted ledger entries periodically; report drift,
--    never silently rewrite the cache.
-- 7. D1 batch behavior, concurrent debit and rollback semantics still require D1-specific tests.


-- === Refund workflow ===
CREATE TABLE refunds (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,
    original_purchase_transaction_id TEXT NOT NULL UNIQUE
        REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    refund_transaction_id TEXT UNIQUE
        REFERENCES ledger_transactions(id) ON DELETE RESTRICT,
    amount_irr INTEGER NOT NULL CHECK (amount_irr > 0 AND amount_irr <= 9007199254740991),
    status TEXT NOT NULL CHECK (status IN ('requested','approved','posted','rejected')),
    reason_code TEXT NOT NULL,
    reason_text TEXT NOT NULL CHECK (length(trim(reason_text)) > 0),
    verified_no_service_at INTEGER,
    verified_by TEXT REFERENCES users(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (
      (status IN ('requested','rejected') AND refund_transaction_id IS NULL)
      OR (status = 'approved' AND refund_transaction_id IS NULL
          AND verified_no_service_at IS NOT NULL AND verified_by IS NOT NULL)
      OR (status = 'posted' AND refund_transaction_id IS NOT NULL
          AND verified_no_service_at IS NOT NULL AND verified_by IS NOT NULL)
    )
) STRICT;
CREATE INDEX idx_refunds_status_created ON refunds(status, created_at);

CREATE TRIGGER trg_refunds_insert_requested_only
BEFORE INSERT ON refunds
WHEN NEW.status != 'requested' OR NEW.refund_transaction_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'refund_must_start_requested');
END;

CREATE TRIGGER trg_refunds_approval_guard
BEFORE UPDATE OF status ON refunds
WHEN OLD.status != NEW.status AND NEW.status = 'approved'
BEGIN
  SELECT CASE WHEN OLD.status != 'requested'
    OR NEW.verified_no_service_at IS NULL OR NEW.verified_by IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM orders o
      JOIN ledger_transactions p ON p.id = NEW.original_purchase_transaction_id
      WHERE o.id = NEW.order_id AND o.status = 'failed'
        AND p.status = 'posted' AND p.transaction_type = 'purchase_debit'
        AND p.reference_type = 'order' AND p.reference_id = o.id
        AND NEW.amount_irr = o.total_irr
        AND NOT EXISTS (
          SELECT 1 FROM ledger_transactions reversal
          WHERE reversal.reversal_of_transaction_id = p.id
            AND reversal.status = 'posted'
        )
    )
    THEN RAISE(ABORT, 'refund_requires_definitive_failure_and_full_paid_order') END;
END;

CREATE TRIGGER trg_refunds_posted_guard
BEFORE UPDATE OF status ON refunds
WHEN OLD.status != NEW.status AND NEW.status = 'posted'
BEGIN
  SELECT CASE WHEN OLD.status != 'approved' OR NEW.refund_transaction_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM ledger_transactions t
      WHERE t.id = NEW.refund_transaction_id AND t.status = 'posted'
        AND t.transaction_type = 'refund_credit'
        AND t.reference_type = 'refund' AND t.reference_id = NEW.id
    )
    THEN RAISE(ABORT, 'refund_posted_requires_matching_posted_ledger_transaction') END;
END;

CREATE TRIGGER trg_refunds_status_transition_guard
BEFORE UPDATE OF status ON refunds
WHEN OLD.status != NEW.status
 AND NOT (
   (OLD.status = 'requested' AND NEW.status IN ('approved','rejected'))
   OR (OLD.status = 'approved' AND NEW.status = 'posted')
 )
BEGIN
  SELECT RAISE(ABORT, 'invalid_refund_status_transition');
END;

CREATE TRIGGER trg_refunds_identity_immutable
BEFORE UPDATE ON refunds
WHEN NEW.id != OLD.id OR NEW.order_id != OLD.order_id
  OR NEW.original_purchase_transaction_id != OLD.original_purchase_transaction_id
  OR NEW.amount_irr != OLD.amount_irr OR NEW.reason_code != OLD.reason_code
  OR NEW.reason_text != OLD.reason_text OR NEW.created_at != OLD.created_at
 OR (OLD.status != 'requested' AND (
      NEW.verified_no_service_at IS NOT OLD.verified_no_service_at
      OR NEW.verified_by IS NOT OLD.verified_by
    ))
 OR (OLD.refund_transaction_id IS NOT NULL
      AND NEW.refund_transaction_id IS NOT OLD.refund_transaction_id)
BEGIN
  SELECT RAISE(ABORT, 'refund_identity_is_immutable');
END;

CREATE TRIGGER trg_refunds_no_delete
BEFORE DELETE ON refunds
BEGIN
  SELECT RAISE(ABORT, 'refund_history_is_immutable');
END;

-- === Durable Outbox ===
CREATE TABLE outbox_events (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL CHECK (event_type IN ('subscription.provision.requested')),
    aggregate_type TEXT NOT NULL CHECK (aggregate_type = 'order'),
    aggregate_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','processing','retry','delivered','dead')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    available_at INTEGER NOT NULL,
    locked_until INTEGER,
    lock_token TEXT,
    ack_lock_token TEXT,
    claimed_at INTEGER,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    last_error_code TEXT,
    CHECK (
      (status = 'processing' AND locked_until IS NOT NULL AND lock_token IS NOT NULL AND claimed_at IS NOT NULL)
      OR (status != 'processing' AND locked_until IS NULL AND lock_token IS NULL)
    ),
    CHECK ((status = 'delivered' AND delivered_at IS NOT NULL)
       OR (status != 'delivered' AND delivered_at IS NULL))
) STRICT;
CREATE INDEX idx_outbox_ready ON outbox_events(status, available_at, locked_until);

-- Only pending/retry or expired processing leases can be claimed.
CREATE TRIGGER trg_outbox_claim_guard
BEFORE UPDATE ON outbox_events
WHEN NEW.status = 'processing' AND OLD.status != 'processing'
 AND (NOT (OLD.status IN ('pending','retry') AND OLD.available_at <= NEW.claimed_at)
      OR NEW.attempt_count != OLD.attempt_count + 1)
BEGIN
  SELECT RAISE(ABORT, 'outbox_event_not_claimable');
END;

CREATE TRIGGER trg_outbox_processing_reclaim_guard
BEFORE UPDATE ON outbox_events
WHEN NEW.status = 'processing' AND OLD.status = 'processing'
 AND (OLD.locked_until IS NULL OR OLD.locked_until > NEW.claimed_at
      OR NEW.lock_token = OLD.lock_token
      OR NEW.attempt_count != OLD.attempt_count + 1)
BEGIN
  SELECT RAISE(ABORT, 'outbox_processing_lease_not_expired_or_token_not_rotated');
END;

CREATE TRIGGER trg_outbox_status_transition_guard
BEFORE UPDATE OF status ON outbox_events
WHEN OLD.status != NEW.status
 AND NOT (
   (OLD.status IN ('pending','retry') AND NEW.status = 'processing')
   OR (OLD.status = 'processing' AND NEW.status IN ('retry','delivered','dead'))
 )
BEGIN
  SELECT RAISE(ABORT, 'invalid_outbox_status_transition');
END;

CREATE TRIGGER trg_outbox_delivery_guard
BEFORE UPDATE OF status ON outbox_events
WHEN NEW.status = 'delivered' AND OLD.status != 'delivered'
 AND (OLD.status != 'processing' OR NEW.ack_lock_token IS NOT OLD.lock_token)
BEGIN
  SELECT RAISE(ABORT, 'outbox_delivery_requires_current_claim');
END;

CREATE TRIGGER trg_outbox_identity_immutable
BEFORE UPDATE ON outbox_events
WHEN NEW.id != OLD.id OR NEW.event_type != OLD.event_type
 OR NEW.aggregate_type != OLD.aggregate_type OR NEW.aggregate_id != OLD.aggregate_id
 OR NEW.idempotency_key != OLD.idempotency_key
 OR NEW.payload_json != OLD.payload_json OR NEW.created_at != OLD.created_at
 OR (OLD.status = 'delivered' AND NEW.ack_lock_token IS NOT OLD.ack_lock_token)
BEGIN
  SELECT RAISE(ABORT, 'outbox_event_identity_is_immutable');
END;

CREATE TRIGGER trg_outbox_no_delete
BEFORE DELETE ON outbox_events
BEGIN
  SELECT RAISE(ABORT, 'outbox_event_history_is_immutable');
END;

-- === Order payment and event atomicity ===
CREATE UNIQUE INDEX uq_purchase_debit_per_order
  ON ledger_transactions(reference_type, reference_id)
  WHERE transaction_type = 'purchase_debit';

CREATE TRIGGER trg_order_paid_requires_purchase
BEFORE UPDATE OF status ON orders
WHEN OLD.status != NEW.status AND NEW.status = 'paid'
BEGIN
  SELECT CASE WHEN OLD.status != 'pending_payment'
    OR NOT EXISTS (
      SELECT 1 FROM ledger_transactions t
      WHERE t.status = 'posted' AND t.transaction_type = 'purchase_debit'
        AND t.reference_type = 'order' AND t.reference_id = NEW.id
        AND t.actor_type = 'customer' AND t.actor_user_id = NEW.customer_user_id
        AND t.currency_code = NEW.currency_code
    )
    OR NOT EXISTS (
      SELECT 1 FROM wallets w
      JOIN ledger_transactions t ON t.reference_type = 'order'
        AND t.reference_id = NEW.id AND t.transaction_type = 'purchase_debit'
      WHERE w.user_id = NEW.customer_user_id
        AND (
          SELECT COALESCE(SUM(CASE e.side WHEN 'debit' THEN -e.amount_irr ELSE e.amount_irr END),0)
          FROM ledger_entries e WHERE e.transaction_id = t.id
            AND e.account_id = w.ledger_account_id
        ) = -NEW.total_irr
    )
    OR (SELECT COALESCE(SUM(line_total_irr),0) FROM order_items WHERE order_id=NEW.id)
       != NEW.subtotal_irr
    THEN RAISE(ABORT, 'order_paid_requires_exact_posted_purchase') END;
END;

CREATE TRIGGER trg_order_paid_create_provision_event
AFTER UPDATE OF status ON orders
WHEN OLD.status != 'paid' AND NEW.status = 'paid'
BEGIN
  INSERT INTO outbox_events
    (id,event_type,aggregate_type,aggregate_id,idempotency_key,payload_json,
     status,attempt_count,available_at,created_at)
  SELECT 'outbox-provision-' || NEW.id,
         'subscription.provision.requested','order',NEW.id,
         'order:' || NEW.id || ':provision:v1',
         json_object('order_id',NEW.id,'customer_user_id',NEW.customer_user_id),
         'pending',0,NEW.paid_at,NEW.paid_at;
END;

CREATE TRIGGER trg_order_refunded_requires_posted_refund
BEFORE UPDATE OF status ON orders
WHEN OLD.status != NEW.status AND NEW.status = 'refunded'
BEGIN
  SELECT CASE WHEN OLD.status != 'failed'
    OR NOT EXISTS (
      SELECT 1 FROM refunds r
      WHERE r.order_id = NEW.id AND r.status = 'posted'
        AND r.amount_irr = NEW.total_irr
        AND EXISTS (
          SELECT 1 FROM ledger_transactions t
          WHERE t.id = r.refund_transaction_id AND t.status = 'posted'
            AND t.transaction_type = 'refund_credit'
            AND t.reference_type = 'refund' AND t.reference_id = r.id
        )
    )
    THEN RAISE(ABORT, 'order_refunded_requires_full_posted_refund') END;
END;

CREATE TRIGGER trg_orders_status_transition_guard
BEFORE UPDATE OF status ON orders
WHEN OLD.status != NEW.status
 AND NOT (
   (OLD.status = 'pending_payment' AND NEW.status IN ('paid','cancelled'))
   OR (OLD.status = 'paid' AND NEW.status = 'provisioning')
   OR (OLD.status = 'provisioning' AND NEW.status IN ('completed','failed','refund_pending'))
   OR (OLD.status = 'refund_pending' AND NEW.status IN ('failed','refunded'))
   OR (OLD.status = 'failed' AND NEW.status = 'refunded')
 )
BEGIN
  SELECT RAISE(ABORT, 'invalid_order_status_transition');
END;

-- Outbox creation is performed by the database trigger on the guarded
-- pending_payment -> paid transition. The service must not insert a second
-- provisioning event manually. The D1 batch still owns the purchase Posting
-- and Order transition; trigger insertion participates in that same transaction.


-- Terminal assignment transitions release every outstanding reservation atomically.
-- A failure observation is retained for audit and linked to each release event.
CREATE TRIGGER trg_worker_assignment_terminal_release_capacity
AFTER UPDATE OF status ON worker_assignments
WHEN OLD.status != NEW.status
 AND NEW.status IN ('ended','failed','revoked')
BEGIN
    INSERT INTO capacity_report_inbox (
        id,source,source_instance_id,idempotency_key,source_event_id,
        payload_hash,payload_json,assignment_id,capacity_pool_id,
        observed_at,received_at,processing_status,processed_at
    )
    SELECT
        'assignment-terminal-inbox-' || NEW.id || '-' || i.id,
        'viran-assignment-lifecycle','viran-d1-lifecycle-v1',
        'assignment-terminal:' || NEW.id || ':' || i.id,
        'assignment-terminal:' || NEW.id || ':' || i.id,
        'assignment-terminal-hash:' || NEW.id || ':' || i.id,
        json_object('assignment_id',NEW.id,'terminal_status',NEW.status,
                    'failure_code',NEW.failure_code),
        NEW.id,p.id,COALESCE(NEW.ended_at,NEW.created_at),
        COALESCE(NEW.ended_at,NEW.created_at),'applied',
        COALESCE(NEW.ended_at,NEW.created_at)
    FROM capacity_reservations r
    JOIN capacity_reservation_items i ON i.reservation_id = r.id
    JOIN capacity_pools p ON p.id = i.capacity_pool_id
    WHERE r.assignment_id = NEW.id
      AND r.status IN ('pending','committed')
      AND (
        (p.accounting_mode = 'measured' AND i.reserved_remaining_amount > 0) OR
        (p.accounting_mode = 'commitment' AND i.committed_remaining_amount > 0)
      );

    INSERT INTO capacity_observations (
        id,inbox_id,observation_purpose,capacity_pool_id,assignment_id,
        metric_type,metric_value,unit,measurement_kind,measurement_epoch,
        sequence_number,stream_id,source,source_instance_id,source_event_id,
        registry_version,confidence_bps,is_estimated,observed_at,received_at,
        created_at
    )
    SELECT
        'assignment-terminal-observation-' || NEW.id || '-' || i.id,
        'assignment-terminal-inbox-' || NEW.id || '-' || i.id,
        'capacity_accounting',p.id,NEW.id,p.resource_type,
        CASE p.accounting_mode
          WHEN 'measured' THEN i.reserved_remaining_amount
          WHEN 'commitment' THEN i.committed_remaining_amount
        END,
        p.unit,p.measurement_kind,'assignment-terminal:' || NEW.id,
        0,'assignment-terminal:' || NEW.id || ':' || i.id,
        'viran-assignment-lifecycle','viran-d1-lifecycle-v1',
        'assignment-terminal:' || NEW.id || ':' || i.id,
        'viran-capacity-trigger-v1',10000,1,
        COALESCE(NEW.ended_at,NEW.created_at),
        COALESCE(NEW.ended_at,NEW.created_at),
        COALESCE(NEW.ended_at,NEW.created_at)
    FROM capacity_reservations r
    JOIN capacity_reservation_items i ON i.reservation_id = r.id
    JOIN capacity_pools p ON p.id = i.capacity_pool_id
    WHERE r.assignment_id = NEW.id
      AND r.status IN ('pending','committed')
      AND (
        (p.accounting_mode = 'measured' AND i.reserved_remaining_amount > 0) OR
        (p.accounting_mode = 'commitment' AND i.committed_remaining_amount > 0)
      );

    UPDATE capacity_reservation_items
       SET release_observation_id =
           'assignment-terminal-observation-' || NEW.id || '-' || id
     WHERE id IN (
       SELECT i.id
       FROM capacity_reservations r
       JOIN capacity_reservation_items i ON i.reservation_id = r.id
       JOIN capacity_pools p ON p.id = i.capacity_pool_id
       WHERE r.assignment_id = NEW.id
         AND r.status IN ('pending','committed')
         AND (
           (p.accounting_mode = 'measured' AND i.reserved_remaining_amount > 0) OR
           (p.accounting_mode = 'commitment' AND i.committed_remaining_amount > 0)
         )
     );

    INSERT INTO capacity_accounting_events (
        id,capacity_pool_id,reservation_id,reservation_item_id,
        assignment_id,observation_id,event_type,accounting_mode,unit,
        delta_reserved_amount,delta_consumed_amount,delta_committed_amount,
        delta_released_amount,delta_overage_amount,idempotency_key,
        occurred_at,recorded_at,metadata_json
    )
    SELECT
        'assignment-terminal-release-' || NEW.id || '-' || i.id,
        p.id,r.id,i.id,NEW.id,
        'assignment-terminal-observation-' || NEW.id || '-' || i.id,
        'release',p.accounting_mode,p.unit,
        CASE WHEN p.accounting_mode='measured'
             THEN -i.reserved_remaining_amount ELSE 0 END,
        0,
        CASE WHEN p.accounting_mode='commitment'
             THEN -i.committed_remaining_amount ELSE 0 END,
        CASE WHEN p.accounting_mode='measured'
             THEN i.reserved_remaining_amount
             ELSE i.committed_remaining_amount END,
        0,
        'assignment-terminal-release:' || NEW.id || ':' || i.id,
        COALESCE(NEW.ended_at,NEW.created_at),
        COALESCE(NEW.ended_at,NEW.created_at),
        json_object('terminal_status',NEW.status,'failure_code',NEW.failure_code)
    FROM capacity_reservations r
    JOIN capacity_reservation_items i ON i.reservation_id = r.id
    JOIN capacity_pools p ON p.id = i.capacity_pool_id
    WHERE r.assignment_id = NEW.id
      AND r.status IN ('pending','committed')
      AND (
        (p.accounting_mode = 'measured' AND i.reserved_remaining_amount > 0) OR
        (p.accounting_mode = 'commitment' AND i.committed_remaining_amount > 0)
      );

    UPDATE capacity_reservations
       SET status='released',
           released_at=COALESCE(NEW.ended_at,NEW.created_at),
           updated_at=COALESCE(NEW.ended_at,NEW.created_at)
     WHERE assignment_id=NEW.id
       AND status IN ('pending','committed');
END;


-- Confirmed worker health failure propagates to assignments, then releases capacity.
-- 'suspected' and 'degraded' are deliberately non-terminal and do not trigger failover.
CREATE TRIGGER trg_worker_terminal_health_fails_assignments
AFTER UPDATE OF status ON workers
WHEN OLD.status != NEW.status
 AND NEW.status IN ('unhealthy','disabled','deleted')
BEGIN
    UPDATE worker_assignments
       SET status='failed',
           ended_at=COALESCE(NEW.disabled_at,NEW.updated_at),
           failure_code=CASE NEW.status
               WHEN 'unhealthy' THEN 'worker_unhealthy'
               WHEN 'disabled' THEN 'worker_disabled'
               ELSE 'worker_deleted'
           END,
           failure_detail='Worker entered terminal health state: ' || NEW.status
     WHERE worker_id=NEW.id
       AND status IN ('provisioning','active','draining');
END;


-- === Worker Failover Admin Notification Outbox ===
-- Separate from order provisioning outbox; payloads contain internal IDs only.
CREATE TABLE worker_failover_outbox (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL CHECK (event_type IN (
        'worker.failover.completed','worker.failover.no_candidate'
    )),
    decision_id TEXT NOT NULL REFERENCES worker_selection_decisions(id) ON DELETE RESTRICT,
    assignment_id TEXT REFERENCES worker_assignments(id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL UNIQUE,
    payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','processing','retry','delivered','dead')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    available_at INTEGER NOT NULL,
    locked_until INTEGER,
    lock_token TEXT,
    ack_lock_token TEXT,
    claimed_at INTEGER,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    last_error_code TEXT,
    CHECK (
      (event_type = 'worker.failover.completed' AND assignment_id IS NOT NULL)
      OR (event_type = 'worker.failover.no_candidate' AND assignment_id IS NULL)
    ),
    CHECK (
      (status = 'processing' AND locked_until IS NOT NULL
       AND lock_token IS NOT NULL AND claimed_at IS NOT NULL)
      OR (status != 'processing' AND locked_until IS NULL AND lock_token IS NULL)
    ),
    CHECK ((status = 'delivered' AND delivered_at IS NOT NULL)
       OR (status != 'delivered' AND delivered_at IS NULL))
) STRICT;
CREATE INDEX idx_worker_failover_outbox_ready
    ON worker_failover_outbox(status, available_at, locked_until);

CREATE TRIGGER trg_worker_failover_outbox_claim_guard
BEFORE UPDATE ON worker_failover_outbox
WHEN NEW.status = 'processing' AND OLD.status != 'processing'
 AND (NOT (OLD.status IN ('pending','retry') AND OLD.available_at <= NEW.claimed_at)
      OR NEW.attempt_count != OLD.attempt_count + 1)
BEGIN
  SELECT RAISE(ABORT, 'worker_failover_outbox_event_not_claimable');
END;

CREATE TRIGGER trg_worker_failover_outbox_reclaim_guard
BEFORE UPDATE ON worker_failover_outbox
WHEN NEW.status = 'processing' AND OLD.status = 'processing'
 AND (OLD.locked_until IS NULL OR OLD.locked_until > NEW.claimed_at
      OR NEW.lock_token = OLD.lock_token
      OR NEW.attempt_count != OLD.attempt_count + 1)
BEGIN
  SELECT RAISE(ABORT, 'worker_failover_outbox_lease_not_expired_or_token_not_rotated');
END;

CREATE TRIGGER trg_worker_failover_outbox_transition_guard
BEFORE UPDATE OF status ON worker_failover_outbox
WHEN OLD.status != NEW.status
 AND NOT (
   (OLD.status IN ('pending','retry') AND NEW.status = 'processing')
   OR (OLD.status = 'processing' AND NEW.status IN ('retry','delivered','dead'))
 )
BEGIN
  SELECT RAISE(ABORT, 'invalid_worker_failover_outbox_transition');
END;

CREATE TRIGGER trg_worker_failover_outbox_delivery_guard
BEFORE UPDATE OF status ON worker_failover_outbox
WHEN NEW.status = 'delivered' AND OLD.status != 'delivered'
 AND (OLD.status != 'processing' OR NEW.ack_lock_token IS NOT OLD.lock_token)
BEGIN
  SELECT RAISE(ABORT, 'worker_failover_outbox_delivery_requires_current_claim');
END;

CREATE TRIGGER trg_worker_failover_outbox_identity_immutable
BEFORE UPDATE ON worker_failover_outbox
WHEN NEW.id != OLD.id OR NEW.event_type != OLD.event_type
 OR NEW.decision_id != OLD.decision_id
 OR NEW.assignment_id IS NOT OLD.assignment_id
 OR NEW.idempotency_key != OLD.idempotency_key
 OR NEW.payload_json != OLD.payload_json
 OR NEW.created_at != OLD.created_at
 OR (OLD.status = 'delivered' AND NEW.ack_lock_token IS NOT OLD.ack_lock_token)
BEGIN
  SELECT RAISE(ABORT, 'worker_failover_outbox_identity_is_immutable');
END;

CREATE TRIGGER trg_worker_failover_outbox_no_delete
BEFORE DELETE ON worker_failover_outbox
BEGIN
  SELECT RAISE(ABORT, 'worker_failover_outbox_history_is_immutable');
END;


-- Stable permission code; role grants are assigned by the authorized admin setup flow.
INSERT INTO permissions (id, code, description, created_at)
VALUES (
    'permission-worker-failover-notify-v1',
    'worker.failover.notify',
    'Receive VIRAN worker failover operational notifications',
    0
);
