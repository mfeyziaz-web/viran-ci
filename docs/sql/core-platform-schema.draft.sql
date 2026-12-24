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

PRAGMA foreign_keys = ON;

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

PRAGMA foreign_keys = ON;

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
        WHERE p.id = NEW.capacity_pool_id
          AND r.status = 'pending'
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
