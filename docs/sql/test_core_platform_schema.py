from pathlib import Path
import sqlite3
import unittest


SCHEMA_PATH = Path(__file__).with_name("core-platform-schema.draft.sql")


class CorePlatformSchemaTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))

    def tearDown(self):
        self.db.close()

    def seed_customer_subscription(self):
        db = self.db
        db.execute("INSERT INTO users(id,status,created_at,updated_at) VALUES('u1','active',1,1)")
        db.execute("""
          INSERT INTO user_identities
            (id,user_id,provider,provider_user_id,is_primary,created_at)
          VALUES ('ident1','u1','telegram','9007199254740993123',1,1)
        """)
        db.execute("""
          INSERT INTO products(id,code,name,status,created_at,updated_at)
          VALUES ('p','basic','Basic','active',1,1)
        """)
        db.execute("""
          INSERT INTO product_versions
            (id,product_id,version_number,quota_bytes,duration_seconds,price_irr,
             currency_code,display_quota_value,display_quota_unit,status,created_at)
          VALUES ('pv','p',1,1000000000,2592000,500000,'IRR',1,'GB','active',1)
        """)
        db.execute("""
          INSERT INTO orders
            (id,order_number,customer_user_id,status,currency_code,subtotal_irr,
             discount_irr,total_irr,idempotency_key,created_at)
          VALUES ('o','ORD-1','u1','pending_payment','IRR',500000,0,500000,'order-u1-1',1)
        """)
        db.execute("""
          INSERT INTO order_items
            (id,order_id,customer_user_id,product_id,product_version_id,snapshot_title,
             snapshot_quota_bytes,snapshot_duration_seconds,snapshot_unit_price_irr,
             snapshot_currency_code,quantity,line_total_irr,created_at)
          VALUES ('oi','o','u1','p','pv','Basic 1GB',1000000000,2592000,
                  500000,'IRR',1,500000,1)
        """)
        db.execute("""
          INSERT INTO subscriptions
            (id,customer_user_id,order_item_id,status,quota_bytes,created_at,updated_at)
          VALUES ('s','u1','oi','pending_provision',1000000000,1,1)
        """)
        db.execute("""
          INSERT INTO cloudflare_accounts
            (id,label,cloudflare_account_id,status,api_token_ciphertext,
             token_key_version,created_at,updated_at)
          VALUES ('ac','Account 1','cf-ac-1','active','ciphertext',1,1,1)
        """)
        db.execute("""
          INSERT INTO workers
            (id,account_id,worker_name,status,protocol_capabilities_json,created_at,updated_at)
          VALUES ('w','ac','worker-1','active','["vless"]',1,1)
        """)
        db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at)
          VALUES ('a','s','w','ac',1,'provisioning','normal','assign-1',1)
        """)
        db.commit()

    def test_complete_schema_builds(self):
        names = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        required = {
            "users", "user_identities", "roles", "permissions", "role_permissions",
            "user_roles", "products", "product_versions", "orders", "order_items",
            "subscriptions", "subscription_credentials", "worker_assignments",
            "quota_leases", "usage_batches", "cloudflare_accounts", "workers",
            "capacity_pools", "capacity_reservations", "capacity_reservation_items",
            "capacity_report_inbox", "capacity_observations", "capacity_accounting_events",
        }
        self.assertTrue(required.issubset(names))

    def test_telegram_provider_id_is_text_and_unique(self):
        self.seed_customer_subscription()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO user_identities
                (id,user_id,provider,provider_user_id,is_primary,created_at)
              VALUES ('ident2','u1','telegram','9007199254740993123',0,2)
            """)

    def test_subscription_must_match_order_item_customer(self):
        self.seed_customer_subscription()
        self.db.execute("INSERT INTO users(id,status,created_at,updated_at) VALUES('u2','active',2,2)")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO subscriptions
                (id,customer_user_id,order_item_id,status,quota_bytes,created_at,updated_at)
              VALUES ('s-wrong','u2','oi','pending_provision',1000,2,2)
            """)

    def test_one_active_credential_per_subscription(self):
        self.seed_customer_subscription()
        self.db.execute("""
          INSERT INTO subscription_credentials
            (id,subscription_id,credential_type,credential_hash,credential_version,
             status,created_at)
          VALUES ('c1','s','vless','hash-1',1,'active',1)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO subscription_credentials
                (id,subscription_id,credential_type,credential_hash,credential_version,
                 status,created_at)
              VALUES ('c2','s','vless','hash-2',2,'active',2)
            """)

    def test_quota_lease_is_bound_to_exact_assignment_subscription_worker(self):
        self.seed_customer_subscription()
        self.db.execute("""
          INSERT INTO quota_leases
            (id,subscription_id,assignment_id,worker_id,granted_bytes,
             consumed_reported_bytes,remaining_bytes,status,idempotency_key,
             issued_at,expires_at)
          VALUES ('l1','s','a','w',500000000,0,500000000,'active','lease-1',2,100)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_leases
                (id,subscription_id,assignment_id,worker_id,granted_bytes,
                 consumed_reported_bytes,remaining_bytes,status,idempotency_key,
                 issued_at,expires_at)
              VALUES ('l2','s','a','wrong-worker',1000,0,1000,'active','lease-2',2,100)
            """)

    def test_usage_batch_requires_matching_lease_and_exact_payload_sum(self):
        self.seed_customer_subscription()
        self.db.execute("""
          INSERT INTO quota_leases
            (id,subscription_id,assignment_id,worker_id,granted_bytes,
             consumed_reported_bytes,remaining_bytes,status,idempotency_key,
             issued_at,expires_at)
          VALUES ('l1','s','a','w',500000000,0,500000000,'active','lease-1',2,100)
        """)
        self.db.execute("""
          INSERT INTO usage_batches
            (id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
             sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
             received_at,idempotency_key,payload_hash,integrity_status)
          VALUES ('ub1','batch-1','s','a','w','l1',1,100,200,300,3,4,
                  'usage-1','sha256','received')
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO usage_batches
                (id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
                 sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
                 received_at,idempotency_key,payload_hash,integrity_status)
              VALUES ('ub2','batch-2','s','a','w','l1',2,100,200,999,3,4,
                      'usage-2','sha256','received')
            """)

    def test_late_batch_can_reference_terminal_assignment_history(self):
        self.seed_customer_subscription()
        self.db.execute("""
          INSERT INTO quota_leases
            (id,subscription_id,assignment_id,worker_id,granted_bytes,
             consumed_reported_bytes,remaining_bytes,status,idempotency_key,
             issued_at,expires_at,closed_at)
          VALUES ('l1','s','a','w',500000000,100,0,'expired','lease-1',2,100,100)
        """)
        self.db.execute("""
          UPDATE worker_assignments
             SET status='failed', ended_at=101 WHERE id='a'
        """)
        self.db.execute("""
          INSERT INTO usage_batches
            (id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
             sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
             received_at,idempotency_key,payload_hash,integrity_status)
          VALUES ('ub-late','batch-late','s','a','w','l1',1,10,20,30,99,102,
                  'usage-late','sha256','received')
        """)
        self.assertEqual(self.db.execute(
            "SELECT billable_bytes FROM usage_batches WHERE id='ub-late'"
        ).fetchone()[0], 30)


if __name__ == "__main__":
    unittest.main()
