-- VIRAN Financial Ledger Schema
-- DRAFT ONLY. NOT A MIGRATION. Depends on the existing users(id) table.
-- Integer IRR only; timestamps are UTC Unix milliseconds.
-- Apply only to a disposable SQLite database until D1-specific tests pass.

PRAGMA foreign_keys = ON;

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

    SELECT CASE WHEN NEW.transaction_type = 'reversal' AND NOT EXISTS (
        SELECT 1 FROM ledger_transactions original
        WHERE original.id = NEW.reversal_of_transaction_id
          AND original.status = 'posted'
          AND original.transaction_type != 'reversal'
          AND original.currency_code = NEW.currency_code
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
