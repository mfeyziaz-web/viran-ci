from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "migrations"


def apply_migrations(db):
    files = sorted(MIGRATIONS.glob("[0-9][0-9][0-9][0-9]_*.sql"))
    versions = [int(path.name[:4]) for path in files]
    if versions != list(range(1, len(files) + 1)):
        raise AssertionError(f"Migration chain is not contiguous: {versions}")
    for path in files:
        db.executescript(path.read_text(encoding="utf-8"))


def seed_commerce_and_worker(db):
    db.execute("INSERT INTO users(id,status,created_at,updated_at) VALUES('u1','active',1,1)")
    db.execute("""INSERT INTO user_identities
      (id,user_id,provider,provider_user_id,is_primary,created_at)
      VALUES('ident1','u1','telegram','9007199254740993123',1,1)""")
    db.execute("""INSERT INTO products(id,code,name,status,created_at,updated_at)
      VALUES('p','basic','Basic','active',1,1)""")
    db.execute("""INSERT INTO product_versions
      (id,product_id,version_number,quota_bytes,duration_seconds,price_irr,
       currency_code,display_quota_value,display_quota_unit,status,created_at)
      VALUES('pv','p',1,2000,2592000,500000,'IRR',1,'GB','active',1)""")
    db.execute("""INSERT INTO orders
      (id,order_number,customer_user_id,status,currency_code,subtotal_irr,
       discount_irr,total_irr,idempotency_key,created_at)
      VALUES('o','ORD-1','u1','paid','IRR',500000,0,500000,'order-u1-1',1)""")
    db.execute("""INSERT INTO order_items
      (id,order_id,customer_user_id,product_id,product_version_id,snapshot_title,
       snapshot_quota_bytes,snapshot_duration_seconds,snapshot_unit_price_irr,
       snapshot_currency_code,quantity,line_total_irr,created_at)
      VALUES('oi','o','u1','p','pv','Basic 2000B',2000,2592000,
             500000,'IRR',1,500000,1)""")
    db.execute("""INSERT INTO subscriptions
      (id,customer_user_id,order_item_id,status,quota_bytes,created_at,updated_at)
      VALUES('s','u1','oi','active',2000,1,1)""")
    db.execute("""INSERT INTO cloudflare_accounts
      (id,label,cloudflare_account_id,status,api_token_ciphertext,
       token_key_version,created_at,updated_at)
      VALUES('ac','Account 1','cf-ac-1','active','ciphertext',1,1,1)""")
    db.execute("""INSERT INTO workers
      (id,account_id,worker_name,status,protocol_capabilities_json,created_at,updated_at)
      VALUES('w','ac','worker-1','active','["vless"]',1,1)""")
    db.execute("""INSERT INTO worker_assignments
      (id,subscription_id,worker_id,account_id,generation,status,
       operation_type,idempotency_key,created_at)
      VALUES('a','s','w','ac',1,'active','normal','assign-1',1)""")


class DataPlaneLeaseSigningKeyPinTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys=ON")
        apply_migrations(self.db)
        seed_commerce_and_worker(self.db)
        self.activate_key()

    def tearDown(self):
        self.db.close()

    def activate_key(self):
        self.db.execute("""INSERT INTO data_plane_source_instances(
          source_instance_id,account_id,worker_id,status,created_at,updated_at
        ) VALUES('source-instance-0001','ac','w','provisioning',1,1)""")
        self.db.execute("""INSERT INTO data_plane_signing_keys(
          key_id,source_instance_id,key_version,algorithm,public_key_raw,status,created_at
        ) VALUES('signing-key-0001','source-instance-0001',1,'Ed25519',?,'pending',1)""",
          (b'k' * 32,))
        self.db.execute("""INSERT INTO data_plane_key_challenges(
          challenge_id,source_instance_id,key_id,key_version,purpose,nonce_hash,
          contract_version,issued_at,expires_at,operation_id,request_fingerprint
        ) VALUES('challenge-0000001','source-instance-0001','signing-key-0001',1,
          'enrollment',?,1,1,100,'enroll-op-1',?)""", ('a' * 64, 'b' * 64))
        self.db.execute("""UPDATE data_plane_key_challenges
          SET result='verified',consumed_at=10,
              completion_operation_id='complete-op-1',
              completion_fingerprint=?,completion_result='activated'
          WHERE challenge_id='challenge-0000001'""", ('d' * 64,))
        self.db.execute("""UPDATE data_plane_signing_keys
          SET status='active',activated_at=10 WHERE key_id='signing-key-0001'""")
        self.db.execute("""UPDATE data_plane_source_instances
          SET status='active',activated_at=10,updated_at=10
          WHERE source_instance_id='source-instance-0001'""")

    def issue_stream(self, lease_id='stream-1'):
        self.db.execute("""INSERT INTO quota_leases(
          id,subscription_id,assignment_id,worker_id,granted_bytes,
          consumed_reported_bytes,remaining_bytes,status,idempotency_key,
          issued_at,expires_at,reporting_mode,session_id,source_instance_id,
          measurement_epoch,reporting_cutoff_at,reporting_state,
          reservation_state,reservation_held_bytes
        ) VALUES(?, 's','a','w',1000,0,1000,'active',?,20,100,
          'data_plane_stream','session-1','source-instance-0001','epoch-1',200,
          'pending','held',1000)""", (lease_id, 'key-' + lease_id))

    def pin(self, lease_id='stream-1'):
        self.db.execute("""INSERT INTO data_plane_lease_signing_key_pins(
          lease_id,source_instance_id,key_id,key_version,pinned_at
        ) VALUES(?,'source-instance-0001','signing-key-0001',1,20)""", (lease_id,))

    def insert_received_batch(self, sequence=0, received_at=120):
        self.db.execute("""INSERT INTO usage_batches(
          id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
          sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
          received_at,idempotency_key,payload_hash,integrity_status,
          source_instance_id,measurement_epoch
        ) VALUES('ub-'||?, 'batch-'||?, 's','a','w','stream-1',?,10,20,30,
          50,?,'idem-'||?, ?, 'received','source-instance-0001','epoch-1')""",
          (sequence, sequence, sequence, received_at, sequence, 'c' * 64))

    def validate_batch(self, sequence=0):
        self.db.execute("""UPDATE usage_batches SET integrity_status='validated'
          WHERE id=?""", ('ub-' + str(sequence),))

    def test_stream_usage_is_rejected_until_exact_lease_key_is_pinned(self):
        self.issue_stream()
        self.insert_received_batch()
        with self.assertRaises(sqlite3.IntegrityError):
            self.validate_batch()
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(), (0, 1000))

    def test_pinned_key_remains_valid_only_during_verify_only_deadline(self):
        self.issue_stream()
        self.pin()
        self.db.execute("""UPDATE data_plane_signing_keys
          SET status='verify_only',verify_until=150 WHERE key_id='signing-key-0001'""")
        self.insert_received_batch(sequence=0, received_at=120)
        self.validate_batch(sequence=0)
        self.insert_received_batch(sequence=1, received_at=151)
        with self.assertRaises(sqlite3.IntegrityError):
            self.validate_batch(sequence=1)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(), (30, 970))

    def test_pin_must_match_active_source_worker_and_exact_active_key(self):
        self.issue_stream()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""INSERT INTO data_plane_lease_signing_key_pins(
              lease_id,source_instance_id,key_id,key_version,pinned_at
            ) VALUES('stream-1','source-instance-0001','signing-key-0001',2,20)""")
        self.pin()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""UPDATE data_plane_lease_signing_key_pins
              SET key_version=2 WHERE lease_id='stream-1'""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM data_plane_lease_signing_key_pins WHERE lease_id='stream-1'")

    def test_final_watermark_must_use_the_pinned_key_version(self):
        self.issue_stream()
        self.pin()
        values = (
          'watermark-1','stream-1','s','a','w','session-1',
          'source-instance-0001','epoch-1',-1,0,0,0,90,150,'d' * 64,2
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""INSERT INTO quota_stream_finalizations(
              id,lease_id,subscription_id,assignment_id,worker_id,session_id,
              source_instance_id,measurement_epoch,final_sequence_number,
              final_bytes_up,final_bytes_down,final_reported_bytes,observed_at,
              received_at,payload_hash,signature_key_version
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", values)
        self.assertEqual(self.db.execute(
          "SELECT reservation_state,reservation_held_bytes FROM quota_leases WHERE id='stream-1'"
        ).fetchone(), ('held', 1000))


if __name__ == "__main__":
    unittest.main()
