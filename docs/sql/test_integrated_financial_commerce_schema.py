from pathlib import Path
import sqlite3
import unittest

DRAFT_SCHEMA_PATH = Path(__file__).with_name("core-platform-schema.integrated.draft.sql")
MIGRATIONS_PATH = Path(__file__).parents[2] / "migrations"
SCHEMA_PATH = MIGRATIONS_PATH / "0001_initial_schema.sql"
ROLES_PATH = MIGRATIONS_PATH / "0002_seed_human_roles.sql"
PERMISSIONS_PATH = MIGRATIONS_PATH / "0003_seed_scoped_operation_permissions.sql"
SUBSCRIPTION_TRANSITIONS_PATH = MIGRATIONS_PATH / "0004_subscription_transition_guards.sql"


class IntegratedFinancialCommerceTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        self.db.executescript(ROLES_PATH.read_text(encoding="utf-8"))
        self.db.executescript(PERMISSIONS_PATH.read_text(encoding="utf-8"))
        self.db.executescript(SUBSCRIPTION_TRANSITIONS_PATH.read_text(encoding="utf-8"))
        self.seed()

    def tearDown(self):
        self.db.close()

    def seed(self):
        db = self.db
        db.executemany(
            "INSERT INTO users(id,status,created_at,updated_at) VALUES(?,'active',1,1)",
            [("customer",), ("finance",)]
        )
        db.execute("""
          INSERT INTO products(id,code,name,status,created_at,updated_at)
          VALUES('p','basic','Basic','active',1,1)
        """)
        db.execute("""
          INSERT INTO product_versions
            (id,product_id,version_number,quota_bytes,duration_seconds,price_irr,
             currency_code,display_quota_value,display_quota_unit,status,created_at)
          VALUES('pv','p',1,1000000000,2592000,500000,'IRR',1,'GB','active',1)
        """)
        db.execute("""
          INSERT INTO orders
            (id,order_number,customer_user_id,status,currency_code,subtotal_irr,
             discount_irr,total_irr,idempotency_key,created_at)
          VALUES('o','ORD-1','customer','pending_payment','IRR',500000,0,500000,'order-1',1)
        """)
        db.execute("""
          INSERT INTO order_items
            (id,order_id,customer_user_id,product_id,product_version_id,snapshot_title,
             snapshot_quota_bytes,snapshot_duration_seconds,snapshot_unit_price_irr,
             snapshot_currency_code,quantity,line_total_irr,created_at)
          VALUES('oi','o','customer','p','pv','Basic',1000000000,2592000,
                 500000,'IRR',1,500000,1)
        """)
        db.executemany("""
          INSERT INTO ledger_accounts
            (id,code,account_type,owner_user_id,currency_code,system_code,created_at)
          VALUES(?,?,?,?,?,?,1)
        """, [
          ("wallet-account","WALLET-CUSTOMER","liability","customer","IRR",None),
          ("bank","BANK-CASH","asset",None,"IRR","bank_cash"),
          ("clearing","SERVICE-CLEARING","clearing",None,"IRR","service_clearing"),
        ])
        db.execute("""
          INSERT INTO wallets
            (id,user_id,ledger_account_id,currency_code,status,created_at,updated_at)
          VALUES('wallet','customer','wallet-account','IRR','active',1,1)
        """)
        # Fund the test wallet with a balanced opening-balance document.
        db.execute("""
          INSERT INTO ledger_transactions
            (id,transaction_type,status,currency_code,idempotency_key,request_hash,
             actor_type,created_at,posted_at)
          VALUES('opening','opening_balance','draft','IRR','opening-key','opening-hash',
                 'system',2,NULL)
        """)
        db.executemany("""
          INSERT INTO ledger_entries(id,transaction_id,account_id,side,amount_irr,created_at)
          VALUES(?, 'opening', ?, ?, 500000, 2)
        """, [
          ("opening-bank","bank","debit"),
          ("opening-wallet","wallet-account","credit"),
        ])
        db.execute("""
          UPDATE ledger_transactions SET status='posted',posted_at=3 WHERE id='opening'
        """)
        db.commit()

    def add_tx(self, txid, tx_type, key, ref_type, ref_id, actor_id, actor_type):
        self.db.execute("""
          INSERT INTO ledger_transactions
            (id,transaction_type,status,currency_code,reference_type,reference_id,
             idempotency_key,request_hash,actor_user_id,actor_type,created_at)
          VALUES(?,?,'draft','IRR',?,?,?,?,?,?,2)
        """, (txid,tx_type,ref_type,ref_id,key,'hash-'+key,actor_id,actor_type))

    def entry(self, eid, txid, account, side, amount):
        self.db.execute("""
          INSERT INTO ledger_entries(id,transaction_id,account_id,side,amount_irr,created_at)
          VALUES(?,?,?,?,?,3)
        """, (eid,txid,account,side,amount))

    def post(self, txid):
        self.db.execute("""
          UPDATE ledger_transactions SET status='posted',posted_at=10 WHERE id=?
        """, (txid,))

    def successful_purchase(self):
        self.add_tx("purchase","purchase_debit","purchase-key","order","o","customer","customer")
        self.entry("pd","purchase","wallet-account","debit",500000)
        self.entry("pc","purchase","clearing","credit",500000)
        self.post("purchase")
        self.db.execute("UPDATE orders SET status='paid',paid_at=10 WHERE id='o'")

    def test_initial_migration_matches_integrated_schema_draft(self):
        draft = DRAFT_SCHEMA_PATH.read_text(encoding="utf-8")
        migration = SCHEMA_PATH.read_text(encoding="utf-8")
        anchor = "CREATE TABLE users"
        self.assertIn(anchor, draft)
        self.assertIn(anchor, migration)
        self.assertEqual(draft[draft.index(anchor):].strip(),
                         migration[migration.index(anchor):].strip())

    def test_worker_failover_notification_permission_is_seeded(self):
        row = self.db.execute("""
          SELECT id, description FROM permissions
          WHERE code='worker.failover.notify'
        """).fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row[0], "permission-worker-failover-notify-v1")
        self.assertIn("failover", row[1].lower())

    def test_order_status_cannot_skip_payment_and_provisioning(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE orders SET status='provisioning' WHERE id='o'")

    def test_approved_refund_verification_is_immutable(self):
        self.prepare_failed_order()
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,created_at,updated_at)
          VALUES('r','o','purchase',500000,'requested','provision_failed',
                 'Verified failure',11,11)
        """)
        self.db.execute("""
          UPDATE refunds SET status='approved',verified_no_service_at=12,
            verified_by='finance',updated_at=12 WHERE id='r'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE refunds SET verified_by='customer' WHERE id='r'")

    def test_delivered_outbox_ack_token_is_immutable(self):
        self.successful_purchase()
        self.db.execute("""
          UPDATE outbox_events SET status='processing',lock_token='token-1',
            locked_until=100,claimed_at=10,attempt_count=attempt_count+1 WHERE aggregate_id='o'
        """)
        self.db.execute("""
          UPDATE outbox_events SET status='delivered',delivered_at=20,
            ack_lock_token=lock_token,locked_until=NULL,lock_token=NULL
          WHERE aggregate_id='o'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE outbox_events SET ack_lock_token='forged'
              WHERE aggregate_id='o'
            """)

    def test_integrated_schema_builds_and_has_single_audit_and_outbox(self):
        names = {r[0] for r in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "users","orders","subscriptions","wallets","ledger_transactions",
            "ledger_entries","refunds","outbox_events","audit_logs"
        }.issubset(names))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='audit_logs'"
        ).fetchone()[0],1)

    def test_successful_purchase_posts_once_and_creates_outbox_atomically(self):
        self.successful_purchase()
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr,version FROM wallets WHERE id='wallet'"
        ).fetchone(),(0,2))
        self.assertEqual(self.db.execute(
            "SELECT status FROM orders WHERE id='o'"
        ).fetchone()[0],"paid")
        row=self.db.execute("""
          SELECT event_type,status,idempotency_key,payload_json
          FROM outbox_events WHERE aggregate_id='o'
        """).fetchone()
        self.assertEqual(row[:3],(
          "subscription.provision.requested","pending","order:o:provision:v1"
        ))
        self.assertIn('"order_id":"o"',row[3])

    def test_purchase_cannot_post_for_wrong_amount(self):
        self.add_tx("purchase","purchase_debit","purchase-key","order","o","customer","customer")
        self.entry("pd","purchase","wallet-account","debit",499999)
        self.entry("pc","purchase","clearing","credit",499999)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("purchase")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0],500000)

    def test_purchase_cannot_post_for_another_actor(self):
        self.add_tx("purchase","purchase_debit","purchase-key","order","o","finance","customer")
        self.entry("pd","purchase","wallet-account","debit",500000)
        self.entry("pc","purchase","clearing","credit",500000)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("purchase")

    def test_order_cannot_be_marked_paid_without_posted_purchase(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE orders SET status='paid',paid_at=10 WHERE id='o'")
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM outbox_events"
        ).fetchone()[0],0)

    def test_second_purchase_document_for_order_is_rejected(self):
        self.successful_purchase()
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_tx("purchase2","purchase_debit","purchase-key-2","order","o","customer","customer")

    def test_unpaid_order_has_no_outbox_or_wallet_debit(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE orders SET status='paid',paid_at=10 WHERE id='o'")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0],500000)
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM outbox_events"
        ).fetchone()[0],0)

    def prepare_failed_order(self):
        self.successful_purchase()
        self.db.execute("UPDATE orders SET status='provisioning' WHERE id='o'")
        self.db.execute("UPDATE orders SET status='failed' WHERE id='o'")

    def test_full_refund_requires_verified_failure_and_restores_wallet(self):
        self.prepare_failed_order()
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,created_at,updated_at)
          VALUES('r','o','purchase',500000,'requested','provision_failed',
                 'Provisioning definitively failed',11,11)
        """)
        self.db.execute("""
          UPDATE refunds SET status='approved',verified_no_service_at=12,
            verified_by='finance',updated_at=12 WHERE id='r'
        """)
        self.add_tx("refund-tx","refund_credit","refund-key","refund","r",None,"system")
        self.entry("rd","refund-tx","clearing","debit",500000)
        self.entry("rc","refund-tx","wallet-account","credit",500000)
        self.post("refund-tx")
        self.db.execute("""
          UPDATE refunds SET status='posted',refund_transaction_id='refund-tx',
            updated_at=13 WHERE id='r'
        """)
        self.db.execute("UPDATE orders SET status='refunded' WHERE id='o'")
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0],500000)
        self.assertEqual(self.db.execute(
            "SELECT status FROM orders WHERE id='o'"
        ).fetchone()[0],"refunded")

    def test_refund_without_verified_no_service_is_rejected(self):
        self.prepare_failed_order()
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,created_at,updated_at)
          VALUES('r','o','purchase',500000,'requested','unknown',
                 'No verified outcome',11,11)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE refunds SET status='approved',updated_at=12 WHERE id='r'
            """)

    def test_refund_is_rejected_when_order_outcome_is_not_definitive(self):
        self.successful_purchase()
        self.db.execute("UPDATE orders SET status='provisioning' WHERE id='o'")
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,created_at,updated_at)
          VALUES('r','o','purchase',500000,'requested','timeout',
                 'Ambiguous timeout',11,11)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE refunds SET status='approved',verified_no_service_at=12,
                verified_by='finance',updated_at=12 WHERE id='r'
            """)

    def test_duplicate_refund_for_order_is_rejected(self):
        self.prepare_failed_order()
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,created_at,updated_at)
          VALUES('r1','o','purchase',500000,'requested','failed','Failed',11,11)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO refunds
                (id,order_id,original_purchase_transaction_id,amount_irr,status,
                 reason_code,reason_text,created_at,updated_at)
              VALUES('r2','o','purchase',500000,'requested','failed','Again',12,12)
            """)

    def test_refund_is_blocked_after_original_purchase_was_reversed(self):
        self.prepare_failed_order()
        self.db.execute("""
          INSERT INTO ledger_transactions
            (id,transaction_type,status,currency_code,idempotency_key,request_hash,
             reversal_of_transaction_id,actor_type,reason,created_at)
          VALUES('purchase-reversal','reversal','draft','IRR','purchase-reversal-key',
                 'purchase-reversal-hash','purchase','system',
                 'Reverse original purchase before refund',11)
        """)
        self.entry("reverse-wallet","purchase-reversal","wallet-account","credit",500000)
        self.entry("reverse-clearing","purchase-reversal","clearing","debit",500000)
        self.post("purchase-reversal")
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,created_at,updated_at)
          VALUES('r-reversed','o','purchase',500000,'requested','failed',
                 'Purchase already reversed',12,12)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE refunds SET status='approved',verified_no_service_at=13,
                verified_by='finance',updated_at=13 WHERE id='r-reversed'
            """)
        self.assertEqual(self.db.execute(
            "SELECT cached_balance_irr FROM wallets WHERE id='wallet'"
        ).fetchone()[0],500000)

    def test_purchase_reversal_is_blocked_after_refund_approval(self):
        self.prepare_failed_order()
        self.db.execute("""
          INSERT INTO refunds
            (id,order_id,original_purchase_transaction_id,amount_irr,status,
             reason_code,reason_text,verified_no_service_at,verified_by,created_at,updated_at)
          VALUES('r-approved','o','purchase',500000,'requested','failed',
                 'Verified failure',NULL,NULL,11,11)
        """)
        self.db.execute("""
          UPDATE refunds SET status='approved',verified_no_service_at=12,
            verified_by='finance',updated_at=12 WHERE id='r-approved'
        """)
        self.db.execute("""
          INSERT INTO ledger_transactions
            (id,transaction_type,status,currency_code,idempotency_key,request_hash,
             reversal_of_transaction_id,actor_type,reason,created_at)
          VALUES('purchase-reversal','reversal','draft','IRR','purchase-reversal-key',
                 'purchase-reversal-hash','purchase','system',
                 'Attempt reversal after refund approval',13)
        """)
        self.entry("reverse-wallet","purchase-reversal","wallet-account","credit",500000)
        self.entry("reverse-clearing","purchase-reversal","clearing","debit",500000)
        with self.assertRaises(sqlite3.IntegrityError):
            self.post("purchase-reversal")

    def test_order_cannot_be_refunded_without_posted_refund(self):
        self.prepare_failed_order()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE orders SET status='refunded' WHERE id='o'")

    def test_outbox_claim_requires_available_event(self):
        self.successful_purchase()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE outbox_events SET status='processing',lock_token='t',
                locked_until=100,claimed_at=0 WHERE aggregate_id='o'
            """)

    def test_outbox_claim_and_expired_lease_reclaim(self):
        self.successful_purchase()
        self.db.execute("""
          UPDATE outbox_events SET status='processing',lock_token='token-1',
            locked_until=100,claimed_at=10,attempt_count=attempt_count+1
          WHERE aggregate_id='o'
        """)
        self.assertEqual(self.db.execute(
            "SELECT attempt_count FROM outbox_events WHERE aggregate_id='o'"
        ).fetchone()[0], 1)
        self.db.execute("""
          UPDATE outbox_events SET lock_token='token-2',
            locked_until=220,claimed_at=120,attempt_count=attempt_count+1
          WHERE aggregate_id='o'
        """)
        self.assertEqual(self.db.execute(
            "SELECT status,lock_token,attempt_count FROM outbox_events WHERE aggregate_id='o'"
        ).fetchone(),("processing","token-2",2))

    def test_outbox_claim_and_reclaim_require_attempt_increment(self):
        self.successful_purchase()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE outbox_events SET status='processing',lock_token='token-1',
                locked_until=100,claimed_at=10 WHERE aggregate_id='o'
            """)
        self.db.execute("""
          UPDATE outbox_events SET status='processing',lock_token='token-1',
            locked_until=100,claimed_at=10,attempt_count=attempt_count+1
          WHERE aggregate_id='o'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE outbox_events SET lock_token='token-2',
                locked_until=220,claimed_at=120 WHERE aggregate_id='o'
            """)

    def test_outbox_cannot_be_delivered_without_active_claim(self):
        self.successful_purchase()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE outbox_events SET status='delivered',delivered_at=20
              WHERE aggregate_id='o'
            """)

    def test_outbox_delivery_requires_current_claim_and_clears_lease(self):
        self.successful_purchase()
        self.db.execute("""
          UPDATE outbox_events SET status='processing',lock_token='token-1',
            locked_until=100,claimed_at=10,attempt_count=attempt_count+1 WHERE aggregate_id='o'
        """)
        self.db.execute("""
          UPDATE outbox_events SET status='delivered',delivered_at=20,
            ack_lock_token=lock_token,locked_until=NULL,lock_token=NULL WHERE aggregate_id='o'
        """)
        self.assertEqual(self.db.execute(
          "SELECT status,delivered_at,lock_token FROM outbox_events WHERE aggregate_id='o'"
        ).fetchone(),("delivered",20,None))

    def test_outbox_event_payload_and_identity_are_immutable(self):
        self.successful_purchase()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE outbox_events SET payload_json='{}' WHERE aggregate_id='o'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM outbox_events WHERE aggregate_id='o'")



    def prepare_usage_fixture(self):
        self.successful_purchase()
        self.db.execute("""
          INSERT INTO subscriptions
            (id,customer_user_id,order_item_id,status,quota_bytes,used_bytes,
             reserved_bytes,starts_at,expires_at,activated_at,created_at,updated_at)
          VALUES('sub','customer','oi','active',1000,0,300,1,10000,1,1,1)
        """)
        self.db.execute("""
          INSERT INTO cloudflare_accounts
            (id,label,cloudflare_account_id,status,api_token_ciphertext,
             token_key_version,created_at,updated_at)
          VALUES('cf','probe','cf-probe','active','test-ciphertext',1,1,1)
        """)
        self.db.execute("""
          INSERT INTO workers
            (id,account_id,worker_name,status,protocol_capabilities_json,created_at,updated_at)
          VALUES('worker','cf','worker-probe','active','{}',1,1)
        """)
        self.db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at,activated_at)
          VALUES('assignment','sub','worker','cf',1,'active','normal',
                 'assignment-key',1,1)
        """)
        self.db.execute("""
          INSERT INTO quota_leases
            (id,subscription_id,assignment_id,worker_id,granted_bytes,
             consumed_reported_bytes,remaining_bytes,status,idempotency_key,
             issued_at,expires_at)
          VALUES('lease','sub','assignment','worker',300,0,300,'active',
                 'lease-key',1,9000)
        """)


    def prepare_subscription_for_suspend(self):
        self.prepare_usage_fixture()
        self.db.execute("""
          UPDATE worker_assignments
             SET status='revoked', ended_at=12
           WHERE id='assignment'
        """)
        self.db.execute("""
          UPDATE quota_leases
             SET status='revoked', remaining_bytes=0, closed_at=12
           WHERE id='lease'
        """)
        self.db.execute("""
          UPDATE subscriptions SET reserved_bytes=0 WHERE id='sub'
        """)

    def add_subscription_audit(self, action, created_at=12, reason="Support request"):
        self.db.execute("""
          INSERT OR IGNORE INTO role_permissions (role_id,permission_id,created_at)
          VALUES('role-finance-v1','permission-subscriptions-operations-transition-v1',1)
        """)
        self.db.execute("""
          INSERT OR IGNORE INTO user_roles
            (id,user_id,role_id,assigned_by,assigned_at)
          VALUES('finance-role-assignment','finance','role-finance-v1','finance',1)
        """)
        self.db.execute("""
          INSERT INTO audit_logs
            (id,actor_user_id,action,target_type,target_id,reason,created_at)
          VALUES(?, 'finance', ?, 'subscription', 'sub', ?, ?)
        """, ("audit-" + action, action, reason, created_at))

    def test_subscription_transition_guard_rejects_unapproved_edges(self):
        self.prepare_usage_fixture()
        with self.assertRaisesRegex(sqlite3.IntegrityError, "invalid_subscription_status_transition"):
            self.db.execute("""
              UPDATE subscriptions SET status='pending_provision', updated_at=12
              WHERE id='sub'
            """)

    def test_subscription_suspend_requires_live_access_to_be_closed_first(self):
        self.prepare_usage_fixture()
        self.add_subscription_audit("subscriptions.suspend")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "subscription_suspend_requires_no_live_assignment"):
            self.db.execute("""
              UPDATE subscriptions SET status='suspended', updated_at=12
              WHERE id='sub'
            """)

    def test_subscription_suspend_rejects_audit_actor_without_permission(self):
        self.prepare_subscription_for_suspend()
        self.db.execute("""
          INSERT INTO audit_logs
            (id,actor_user_id,action,target_type,target_id,reason,created_at)
          VALUES('audit-no-permission','finance','subscriptions.suspend',
                 'subscription','sub','Support request',12)
        """)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "subscription_suspension_requires_reasoned_audit"):
            self.db.execute("""
              UPDATE subscriptions SET status='suspended', updated_at=12
              WHERE id='sub'
            """)

    def test_subscription_suspend_requires_audit_and_preserves_entitlements(self):
        self.prepare_subscription_for_suspend()
        with self.assertRaisesRegex(sqlite3.IntegrityError, "subscription_suspension_requires_reasoned_audit"):
            self.db.execute("""
              UPDATE subscriptions SET status='suspended', updated_at=12
              WHERE id='sub'
            """)

        self.add_subscription_audit("subscriptions.suspend")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "subscription_suspend_must_preserve_entitlements"):
            self.db.execute("""
              UPDATE subscriptions
                 SET status='suspended', quota_bytes=2000, updated_at=12
               WHERE id='sub'
            """)

        self.db.execute("""
          UPDATE subscriptions SET status='suspended', updated_at=12
          WHERE id='sub'
        """)
        row = self.db.execute("""
          SELECT status, quota_bytes, used_bytes, reserved_bytes,
                 starts_at, expires_at, activated_at, ended_at
          FROM subscriptions WHERE id='sub'
        """).fetchone()
        self.assertEqual(row, ("suspended", 1000, 0, 0, 1, 10000, 1, None))

    def test_late_usage_after_suspension_is_reconciled_and_can_exhaust_quota(self):
        self.prepare_subscription_for_suspend()
        self.db.execute("UPDATE subscriptions SET quota_bytes=300 WHERE id='sub'")
        self.add_subscription_audit("subscriptions.suspend")
        self.db.execute("""
          UPDATE subscriptions SET status='suspended', updated_at=12
          WHERE id='sub'
        """)
        self.add_usage_batch(batch_id='late-after-suspend', up=100, down=200)
        self.db.execute("""
          UPDATE usage_batches SET integrity_status='validated'
          WHERE batch_id='late-after-suspend'
        """)
        row = self.db.execute("""
          SELECT status, used_bytes, reserved_bytes, ended_at
          FROM subscriptions WHERE id='sub'
        """).fetchone()
        self.assertEqual(row, ("exhausted", 300, 0, 20))

    def test_subscription_reactivation_requires_new_healthy_service_path(self):
        self.prepare_subscription_for_suspend()
        self.add_subscription_audit("subscriptions.suspend")
        self.db.execute("""
          UPDATE subscriptions SET status='suspended', updated_at=12
          WHERE id='sub'
        """)
        self.add_subscription_audit("subscriptions.reactivate", created_at=13)
        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "subscription_reactivation_requires_healthy_worker_lease_credential_and_capacity"
        ):
            self.db.execute("""
              UPDATE subscriptions SET status='active', updated_at=13
              WHERE id='sub'
            """)
        self.assertEqual(
            self.db.execute("SELECT status FROM subscriptions WHERE id='sub'").fetchone()[0],
            "suspended"
        )

    def add_usage_batch(self, batch_id='batch-1', sequence=1,
                        up=50, down=100, status='received'):
        amount = up + down
        self.db.execute("""
          INSERT INTO usage_batches
            (id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
             sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
             received_at,idempotency_key,payload_hash,integrity_status)
          VALUES(?,?,'sub','assignment','worker','lease',?,?,?,?,?,?,?,?,?)
        """, (batch_id,batch_id,sequence,up,down,amount,10,20,
              'idem-'+batch_id,'hash-'+batch_id,status))

    def test_validated_usage_atomically_updates_subscription_and_lease(self):
        self.prepare_usage_fixture()
        self.add_usage_batch()
        self.db.execute("""
          UPDATE usage_batches SET integrity_status='validated' WHERE batch_id='batch-1'
        """)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes,status FROM subscriptions WHERE id='sub'"
        ).fetchone(),(150,150,'active'))
        self.assertEqual(self.db.execute(
          "SELECT consumed_reported_bytes,remaining_bytes,status FROM quota_leases WHERE id='lease'"
        ).fetchone(),(150,150,'active'))

    def test_duplicate_batch_and_sequence_are_rejected(self):
        self.prepare_usage_fixture()
        self.add_usage_batch()
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_usage_batch(batch_id='batch-duplicate')
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_usage_batch(batch_id='batch-1',sequence=2)

    def test_late_usage_from_ended_assignment_is_accepted_once_without_releasing_reserved_twice(self):
        self.prepare_usage_fixture()
        self.db.execute("""
          UPDATE worker_assignments SET status='failed',ended_at=30
          WHERE id='assignment'
        """)
        self.db.execute("""
          UPDATE quota_leases SET status='expired',closed_at=30,remaining_bytes=0
          WHERE id='lease'
        """)
        self.db.execute("""
          UPDATE subscriptions SET reserved_bytes=0 WHERE id='sub'
        """)
        self.add_usage_batch(batch_id='late-batch',sequence=7,up=20,down=30)
        self.db.execute("""
          UPDATE usage_batches SET integrity_status='validated' WHERE batch_id='late-batch'
        """)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='sub'"
        ).fetchone(),(50,0))
        self.assertEqual(self.db.execute(
          "SELECT consumed_reported_bytes,remaining_bytes,status FROM quota_leases WHERE id='lease'"
        ).fetchone(),(50,0,'expired'))

    def test_exhausting_subscription_releases_other_active_leases(self):
        self.prepare_usage_fixture()
        self.db.execute("""
          UPDATE subscriptions SET quota_bytes=300,reserved_bytes=500 WHERE id='sub'
        """)
        self.db.execute("""
          INSERT INTO quota_leases
            (id,subscription_id,assignment_id,worker_id,granted_bytes,
             consumed_reported_bytes,remaining_bytes,status,idempotency_key,
             issued_at,expires_at)
          VALUES('lease-extra','sub','assignment','worker',200,0,200,'active',
                 'lease-extra-key',1,9000)
        """)
        self.add_usage_batch(up=100,down=200)
        self.db.execute("""
          UPDATE usage_batches SET integrity_status='validated' WHERE batch_id='batch-1'
        """)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes,status FROM subscriptions WHERE id='sub'"
        ).fetchone(),(300,0,'exhausted'))
        self.assertEqual(self.db.execute(
          "SELECT status,remaining_bytes FROM quota_leases WHERE id='lease'"
        ).fetchone(),('exhausted',0))
        self.assertEqual(self.db.execute(
          "SELECT status,remaining_bytes FROM quota_leases WHERE id='lease-extra'"
        ).fetchone(),('revoked',0))

    def test_usage_over_lease_or_subscription_quota_is_blocked(self):
        self.prepare_usage_fixture()
        self.add_usage_batch(up=200,down=150)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE usage_batches SET integrity_status='validated' WHERE batch_id='batch-1'
            """)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='sub'"
        ).fetchone(),(0,300))

    def test_usage_batch_cannot_be_inserted_as_already_validated(self):
        self.prepare_usage_fixture()
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_usage_batch(status='validated')
        self.assertEqual(self.db.execute(
          "SELECT used_bytes FROM subscriptions WHERE id='sub'"
        ).fetchone()[0],0)

    def test_validated_usage_is_immutable_and_cannot_be_applied_twice(self):
        self.prepare_usage_fixture()
        self.add_usage_batch()
        self.db.execute("""
          UPDATE usage_batches SET integrity_status='validated' WHERE batch_id='batch-1'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE usage_batches SET integrity_status='received' WHERE batch_id='batch-1'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE usage_batches SET bytes_down=1 WHERE batch_id='batch-1'
            """)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes FROM subscriptions WHERE id='sub'"
        ).fetchone()[0],150)

if __name__ == "__main__":
    unittest.main()
