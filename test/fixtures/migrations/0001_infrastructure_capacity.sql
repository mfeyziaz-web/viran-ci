CREATE TABLE subscriptions (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN (
        'pending_provision','active','exhausted','expired',
        'suspended','failed','cancelled'
    )),
    quota_bytes INTEGER NOT NULL CHECK (quota_bytes >= 0),
    used_bytes INTEGER NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
    reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
    starts_at INTEGER,
    expires_at INTEGER,
    activated_at INTEGER,
    ended_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (used_bytes <= 9007199254740991),
    CHECK (reserved_bytes <= 9007199254740991),
    CHECK (quota_bytes <= 9007199254740991),
    CHECK (expires_at IS NULL OR starts_at IS NOT NULL)
) STRICT;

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
