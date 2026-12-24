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

-- BLOCKERS BEFORE EXECUTABLE MIGRATION:
-- 1. Confirm all referenced table/column names and parent UNIQUE keys.
-- 2. Test Item conservation and all Item/Reservation state transitions.
-- 3. Enforce that late_adjustment targets a terminal/released Item and that
--    its overage is exactly the newly reported amount.
-- 4. Enforce source, epoch, stream, sequence and observation provenance.
-- 5. Define and enforce exact inverse-vector semantics for reversals.
-- 6. Recalculate is_over_capacity when operational_limit changes.
-- 7. Add integer-overflow guards for every projection arithmetic operation.
-- 8. Test transaction rollback, duplicate idempotency, late reports and
--    concurrent reservations on a disposable SQLite/D1 database.
