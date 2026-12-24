from pathlib import Path
import sqlite3
import unittest


SCHEMA_PATH = Path(__file__).with_name("financial-ledger-schema.draft.sql")
SAFE = 9007199254740991


class FinancialLedgerSchemaTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("""
            CREATE TABLE users (
                id TEXT PRIMARY KEY,
                status TEXT NOT NULL
            ) STRICT
        """)
        self.db.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        self.seed_accounts()

    def tearDown(self):
        self.db.close()

    def seed_accounts(self):
        db = self.db
        db.executemany(
            "INSERT INTO users(id,status) VALUES(?, 'active')",
            [("customer",), ("finance",)]
        )
        db.executemany("""
            INSERT INTO ledger_accounts
              (id,code,account_type,owner_user_id,currency_code,system_code,created_at)
            VALUES(?,?,?,?,?,?,1)
        """, [
            ("wallet-account", "WALLET-CUSTOMER", "liability", "customer", "IRR", None),
            ("bank", "BANK-CASH", "asset", None, "IRR", "bank_cash"),
            ("clearing", "SERVICE-CLEARING", "clearing", None, "IRR", "service_clearing"),
            ("adjustment", "ADJUSTMENT", "expense", None, "IRR", "adjustment_expense"),
        ])
        db.execute("""
            INSERT INTO wallets
              (id,user_id,ledger_account_id,currency_code,status,created_at,updated_at)
            VALUES ('wallet','customer','wallet-account','IRR','active',1,1)
        """)

    def add_transaction(self, txid, tx_type, key, ref_type=None, ref_id=None,
                        actor="finance", actor_type="admin", reason=None,
                        reversal_of=None):
        self.db.execute("""
            INSERT INTO ledger_transactions
              (id,transaction_type,status,currency_code,reference_type,reference_id,
               idempotency_key,request_hash,reversal_of_transaction_id,actor_user_id,
               actor_type,reason,created_at)
            VALUES(?,?,'draft','IRR',?,?,?,?,?,?,?,?,2)
        """, (txid, tx_type, ref_type, ref_id, key, "hash-" + key,
              reversal_of, actor, actor_type, reason))

    def entry(self, entry_id, txid, account, side, amount):
        self.db.execute("""
            INSERT INTO ledger_entries(id,transaction_id,account_id,side,amount_irr,created_at)
            VALUES(?,?,?,?,?,3)
        """, (entry_id, txid, account, side, amount))

    def post(self, txid, at=10):
        self.db.execute("""
            UPDATE ledger_transactions SET status='posted', posted_at=? WHERE id=?
        """, (at, txid))

    def create_deposit_request(self, request_id="dep1", amount=500):
        self.db.execute("""
            INSERT INTO deposit_requests
              (id,user_id,wallet_id,amount_irr,currency_code,status,created_at,updated_at)
            VALUES(?, 'customer','wallet',?,'IRR','submitted',1,1)
        """, (request_id, amount))
        self.db.execute("""
            UPDATE deposit_requests SET status='under_review',
                reviewed_by='finance', reviewed_at=2, updated_at=2 WHERE id=?
        """, (request_id,))

    def test_schema_builds_and_financial_tables_exist(self):
        names = {r[0] for r in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "wallets", "ledger_accounts", "ledger_transactions", "ledger_entries",
            "deposit_requests", "financial_adjustments", "audit_logs"
        }.issubset(names))

    def test_balanced_posting_credits_wallet_and_writes_audit(self):
        self.add_transaction("tx1", "deposit_credit", "deposit-1",
                             "deposit_request", "dep1")
        self.create_deposit_request("dep1", 500)
        self.entry("e1", "tx1", "bank", "debit", 500)
        self.entry("e2", "tx1", "wallet-account", "credit", 500)
        self.post("tx1")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr,version FROM wallets WHERE id='wallet'"
        ).fetchone(), (500, 1))
        self.assertEqual(self.db.execute(
            "SELECT status,ledger_transaction_id FROM deposit_requests WHERE id='dep1'"
        ).fetchone(), ("approved", "tx1"))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM audit_logs WHERE target_id='tx1'"
        ).fetchone()[0], 1)

    def test_unbalanced_transaction_cannot_post(self):
        self.add_transaction("tx1", "opening_balance", "open-1")
        self.entry("e1", "tx1", "bank", "debit", 500)
        self.entry("e2", "tx1", "wallet-account", "credit", 400)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("tx1")

    def test_non_irr_account_is_rejected_in_mvp(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
                INSERT INTO ledger_accounts
                  (id,code,account_type,currency_code,system_code,created_at)
                VALUES('eur','EUR-CLEARING','clearing','EUR','eur-clearing',1)
            """)

    def test_posted_transaction_and_entries_are_immutable(self):
        self.add_transaction("tx1", "opening_balance", "open-1")
        self.entry("e1", "tx1", "bank", "debit", 100)
        self.entry("e2", "tx1", "wallet-account", "credit", 100)
        self.post("tx1")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE ledger_entries SET amount_irr=90 WHERE id='e2'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM ledger_entries WHERE id='e2'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE ledger_transactions SET reason='rewrite' WHERE id='tx1'")

    def test_two_competing_debits_cannot_double_spend_wallet(self):
        self.add_transaction('credit', 'opening_balance', 'credit-1')
        self.entry('c1', 'credit', 'bank', 'debit', 100)
        self.entry('c2', 'credit', 'wallet-account', 'credit', 100)
        self.post('credit')
        self.add_transaction('debit1', 'purchase_debit', 'debit-1')
        self.entry('d1a', 'debit1', 'wallet-account', 'debit', 80)
        self.entry('d1b', 'debit1', 'clearing', 'credit', 80)
        self.post('debit1')
        self.add_transaction('debit2', 'purchase_debit', 'debit-2')
        self.entry('d2a', 'debit2', 'wallet-account', 'debit', 80)
        self.entry('d2b', 'debit2', 'clearing', 'credit', 80)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post('debit2')
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0], 20)

    def test_wallet_cannot_become_negative(self):
        self.add_transaction("credit", "opening_balance", "credit-1")
        self.entry("c1", "credit", "bank", "debit", 100)
        self.entry("c2", "credit", "wallet-account", "credit", 100)
        self.post("credit")
        self.add_transaction("debit", "purchase_debit", "debit-1")
        self.entry("d1", "debit", "wallet-account", "debit", 101)
        self.entry("d2", "debit", "clearing", "credit", 101)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("debit")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0], 100)

    def test_exact_reversal_restores_wallet_and_only_one_reversal_allowed(self):
        self.add_transaction("credit", "opening_balance", "credit-1")
        self.entry("c1", "credit", "bank", "debit", 300)
        self.entry("c2", "credit", "wallet-account", "credit", 300)
        self.post("credit")
        self.add_transaction("reverse", "reversal", "reverse-1",
                             actor="finance", actor_type="admin",
                             reason="Correct erroneous credit", reversal_of="credit")
        self.entry("r1", "reverse", "bank", "credit", 300)
        self.entry("r2", "reverse", "wallet-account", "debit", 300)
        self.post("reverse")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0], 0)
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_transaction("reverse2", "reversal", "reverse-2",
                                 reason="Second reversal", reversal_of="credit")

    def test_reversal_must_match_original_exactly(self):
        self.add_transaction("credit", "opening_balance", "credit-1")
        self.entry("c1", "credit", "bank", "debit", 300)
        self.entry("c2", "credit", "wallet-account", "credit", 300)
        self.post("credit")
        self.add_transaction("reverse", "reversal", "reverse-1",
                             reason="Incorrect reversal", reversal_of="credit")
        self.entry("r1", "reverse", "bank", "credit", 299)
        self.entry("r2", "reverse", "wallet-account", "debit", 299)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("reverse")

    def test_idempotency_key_is_unique(self):
        self.add_transaction("tx1", "opening_balance", "same-key")
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_transaction("tx2", "opening_balance", "same-key")

    def test_deposit_overcredit_is_rejected(self):
        self.create_deposit_request("dep-over", 200)
        self.add_transaction("dep-over-tx", "deposit_credit", "deposit-over",
                             "deposit_request", "dep-over")
        self.entry("do1", "dep-over-tx", "bank", "debit", 250)
        self.entry("do2", "dep-over-tx", "wallet-account", "credit", 200)
        self.entry("do3", "dep-over-tx", "wallet-account", "credit", 50)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("dep-over-tx")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0], 0)

    def test_deposit_cannot_be_credited_twice(self):
        self.create_deposit_request("dep1", 200)
        self.add_transaction("dep-tx1", "deposit_credit", "deposit-1",
                             "deposit_request", "dep1")
        self.entry("e1", "dep-tx1", "bank", "debit", 200)
        self.entry("e2", "dep-tx1", "wallet-account", "credit", 200)
        self.post("dep-tx1")
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_transaction("dep-tx2", "deposit_credit", "deposit-2",
                                 "deposit_request", "dep1")

    def test_adjustment_with_opposite_side_wallet_entry_is_rejected(self):
        self.add_transaction("adj-mixed", "wallet_adjustment", "adj-mixed",
                             "financial_adjustment", "fa-mixed",
                             actor="finance", actor_type="admin",
                             reason="Mixed direction attempt")
        self.entry("am1", "adj-mixed", "adjustment", "debit", 60)
        self.entry("am2", "adj-mixed", "wallet-account", "credit", 50)
        self.entry("am3", "adj-mixed", "wallet-account", "debit", 10)
        self.entry("am4", "adj-mixed", "clearing", "credit", 20)
        self.db.execute("""
            INSERT INTO financial_adjustments
              (id,wallet_id,amount_irr,direction,reason_code,reason_text,
               created_by,ledger_transaction_id,created_at)
            VALUES('fa-mixed','wallet',50,'credit','goodwill','Mixed direction attempt',
                   'finance','adj-mixed',4)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("adj-mixed")

    def test_adjustment_requires_reason_and_matching_record(self):
        self.add_transaction("adj1", "wallet_adjustment", "adj-1",
                             "financial_adjustment", "fa1",
                             actor="finance", actor_type="admin",
                             reason="Approved correction")
        self.entry("a1", "adj1", "adjustment", "debit", 50)
        self.entry("a2", "adj1", "wallet-account", "credit", 50)
        self.db.execute("""
            INSERT INTO financial_adjustments
              (id,wallet_id,amount_irr,direction,reason_code,reason_text,
               created_by,ledger_transaction_id,created_at)
            VALUES('fa1','wallet',50,'credit','goodwill','Approved correction',
                   'finance','adj1',4)
        """)
        self.post("adj1")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0], 50)


if __name__ == "__main__":
    unittest.main()
