from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "migrations"
DO_V2 = ROOT / "docs" / "sql" / "quota-do-final-settlement-v2.draft.sql"
UNIFIED_V3 = ROOT / "docs" / "sql" / "quota-unified-reservation-v3.draft.sql"


def apply_chain(db):
    files = sorted(p for p in MIGRATIONS.glob("[0-9][0-9][0-9][0-9]_*.sql")
                   if int(p.name[:4]) <= 8)
    versions = [int(p.name[:4]) for p in files]
    if versions != list(range(1, 9)):
        raise AssertionError(f"Expected migrations 0001..0008, got {versions}")
    for path in files:
        db.executescript(path.read_text(encoding="utf-8"))
    db.executescript(DO_V2.read_text(encoding="utf-8"))
    db.executescript(UNIFIED_V3.read_text(encoding="utf-8"))


def seed(db, quota=2000):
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
      VALUES('s','u1','oi','active',?,1,1)""", (quota,))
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
    db.commit()


class UnifiedQuotaReservationV3Tests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys=ON")
        apply_chain(self.db)
        seed(self.db)

    def tearDown(self):
        self.db.close()


    def prepare_operator_suspend(self):
        self.db.execute("""INSERT OR IGNORE INTO role_permissions(
          role_id,permission_id,created_at
        ) VALUES('role-operator-v1',
          'permission-subscriptions-operations-transition-v1',1)""")
        self.db.execute("""INSERT INTO user_roles(id,user_id,role_id,assigned_by,assigned_at)
          VALUES('operator-role-assignment','u1','role-operator-v1','u1',1)""")
        self.db.execute("""INSERT INTO subscription_credentials(
          id,subscription_id,credential_type,credential_hash,credential_version,
          status,created_at
        ) VALUES('credential-1','s','vless','credential-hash',1,'active',1)""")

    def suspend_stream_with_held_reservation(self):
        self.issue_stream()
        self.prepare_operator_suspend()
        self.db.execute("""UPDATE worker_assignments
          SET status='revoked',ended_at=150 WHERE id='a'""")
        self.db.execute("""UPDATE quota_leases
          SET status='revoked',closed_at=150 WHERE id='stream-1'""")
        self.db.execute("""UPDATE subscription_credentials
          SET status='revoked',revoked_at=150 WHERE id='credential-1'""")
        self.db.execute("""INSERT INTO audit_logs(
          id,actor_user_id,action,target_type,target_id,reason,metadata_json,created_at
        ) VALUES('suspend-audit','u1','subscriptions.suspend','subscription','s',
          'Operator requested suspension','{"idempotency_key":"suspend-1"}',150)""")
        self.db.execute("""UPDATE subscriptions
          SET status='suspended',updated_at=150 WHERE id='s'""")

    def issue_stream(self, lease_id="stream-1", grant=1000):
        self.db.execute("""INSERT INTO quota_leases(
          id,subscription_id,assignment_id,worker_id,granted_bytes,
          consumed_reported_bytes,remaining_bytes,status,idempotency_key,
          issued_at,expires_at,reporting_mode,session_id,source_instance_id,
          measurement_epoch,reporting_cutoff_at,reporting_state,
          reservation_state,reservation_held_bytes
        ) VALUES(?, 's','a','w',?,0,?,'active',?,10,100,
          'data_plane_stream','session-1','source-1','epoch-1',200,
          'pending','held',?)""",
          (lease_id,grant,grant,"key-"+lease_id,grant))

    def insert_batch(self, seq, up, down, source="source-1", epoch="epoch-1",
                     observed=50, received=120):
        self.db.execute("""INSERT INTO usage_batches(
          id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
          sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
          received_at,idempotency_key,payload_hash,integrity_status,
          source_instance_id,measurement_epoch
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
          (f"ub-{seq}",f"batch-{seq}","s","a","w","stream-1",seq,
           up,down,up+down,observed,received,f"idem-{seq}","a"*64,
           "received",source,epoch))
        self.db.execute("""UPDATE usage_batches SET integrity_status='validated'
          WHERE id=?""",(f"ub-{seq}",))

    def watermark(self, final_seq=0, up=10, down=20, received=150):
        self.db.execute("""INSERT INTO quota_stream_finalizations(
          id,lease_id,subscription_id,assignment_id,worker_id,session_id,
          source_instance_id,measurement_epoch,final_sequence_number,
          final_bytes_up,final_bytes_down,final_reported_bytes,observed_at,
          received_at,payload_hash,signature_key_version
        ) VALUES('wm-1','stream-1','s','a','w','session-1','source-1',
          'epoch-1',?,?,?,?,?,?,?,1)""",
          (final_seq,up,down,up+down,90,received,"b"*64))

    def test_stream_batches_move_bytes_from_held_to_used_without_double_count(self):
        self.issue_stream()
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(0,1000))
        self.insert_batch(0,10,20)
        self.insert_batch(1,30,40)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(100,900))
        self.assertEqual(self.db.execute("""SELECT consumed_reported_bytes,
          remaining_bytes,reservation_held_bytes FROM quota_leases
          WHERE id='stream-1'""").fetchone(),(100,900,900))
        self.assertEqual(self.db.execute(
          "SELECT COUNT(*) FROM usage_batches WHERE accounting_applied=1"
        ).fetchone()[0],2)

    def test_stream_lease_reservation_cannot_be_rewritten_outside_accounting_path(self):
        self.issue_stream()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""UPDATE quota_leases
              SET reservation_held_bytes=500,remaining_bytes=500
              WHERE id='stream-1'""")
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],1000)

    def test_stream_rejects_wrong_source_epoch_and_post_expiry_observation(self):
        self.issue_stream()
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_batch(0,10,20,source="other")
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_batch(1,10,20,observed=101)
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(0,1000))

    def test_incomplete_watermark_keeps_reservation_and_complete_watermark_releases_once(self):
        self.issue_stream()
        self.insert_batch(0,10,20)
        with self.assertRaises(sqlite3.IntegrityError):
            self.watermark(final_seq=1,up=10,down=20)
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],970)
        self.watermark()
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(30,0))
        self.assertEqual(self.db.execute("""SELECT reporting_state,
          reservation_state,reservation_held_bytes FROM quota_leases
          WHERE id='stream-1'""").fetchone(),("finalized","released",0))
        self.assertEqual(self.db.execute(
          "SELECT released_bytes,reason FROM quota_reservation_releases"
        ).fetchone(),(970,"stream_final_watermark"))
        with self.assertRaises(sqlite3.IntegrityError):
            self.watermark()

    def test_legacy_lease_blocks_new_v3_grant_without_guessing_reservation(self):
        # Simulate a row that existed before v3 triggers were installed.
        self.db.execute("DROP TRIGGER trg_quota_lease_v3_mode_guard")
        self.db.execute("DROP TRIGGER trg_quota_lease_v3_insert_guard")
        self.db.execute("""INSERT INTO quota_leases(
          id,subscription_id,assignment_id,worker_id,granted_bytes,
          consumed_reported_bytes,remaining_bytes,status,idempotency_key,
          issued_at,expires_at
        ) VALUES('legacy','s','a','w',100,0,100,'active','legacy-key',10,100)""")
        self.db.execute("""CREATE TRIGGER trg_quota_lease_v3_mode_guard
          BEFORE INSERT ON quota_leases
          WHEN NEW.reporting_mode IS NULL OR NEW.reporting_mode NOT IN ('data_plane_stream','quota_do_final')
          BEGIN SELECT RAISE(ABORT, 'quota_lease_requires_explicit_reporting_mode'); END""")
        self.db.execute("""CREATE TRIGGER trg_quota_lease_v3_insert_guard
          BEFORE INSERT ON quota_leases
          BEGIN SELECT CASE WHEN NEW.session_id IS NULL OR length(NEW.session_id)=0
            OR NEW.source_instance_id IS NULL OR length(NEW.source_instance_id)=0
            OR NEW.measurement_epoch IS NULL OR length(NEW.measurement_epoch)=0
            OR NEW.reporting_cutoff_at IS NULL OR NEW.reporting_cutoff_at<NEW.expires_at
            OR NEW.consumed_reported_bytes!=0 OR NEW.reporting_state!='pending'
            OR NEW.reservation_state!='held' OR NEW.reservation_held_bytes!=NEW.granted_bytes
            OR NEW.remaining_bytes!=NEW.granted_bytes OR NEW.status!='active'
            OR NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.id=NEW.subscription_id
              AND s.status='active' AND s.used_bytes<=s.quota_bytes-s.reserved_bytes-NEW.granted_bytes
              AND (s.expires_at IS NULL OR NEW.expires_at<=s.expires_at))
            OR EXISTS (SELECT 1 FROM quota_leases l WHERE l.subscription_id=NEW.subscription_id
              AND l.reporting_mode IS NULL)
            THEN RAISE(ABORT,'quota_lease_v3_requires_complete_initial_state') END; END""")
        self.db.execute("UPDATE subscriptions SET reserved_bytes=100 WHERE id='s'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.issue_stream(lease_id="stream-blocked",grant=100)
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],100)

    def test_final_watermark_cannot_release_while_a_batch_is_unresolved(self):
        self.issue_stream()
        self.db.execute("""INSERT INTO usage_batches(
          id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
          sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
          received_at,idempotency_key,payload_hash,integrity_status,
          source_instance_id,measurement_epoch
        ) VALUES('pending-batch','pending-batch','s','a','w','stream-1',
          0,10,20,30,50,120,'pending-idem','cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc','received',
          'source-1','epoch-1')""")
        with self.assertRaises(sqlite3.IntegrityError):
            self.watermark(final_seq=-1,up=0,down=0)
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],1000)


    def test_suspend_revokes_access_but_preserves_unsettled_stream_reservation(self):
        self.suspend_stream_with_held_reservation()
        self.assertEqual(self.db.execute(
          "SELECT status,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),("suspended",1000))
        self.assertEqual(self.db.execute("""SELECT status,remaining_bytes,
          reservation_state,reservation_held_bytes FROM quota_leases
          WHERE id='stream-1'""").fetchone(),("revoked",1000,"held",1000))

    def test_suspend_rejects_reservation_mismatch_instead_of_zeroing_it(self):
        self.issue_stream()
        self.prepare_operator_suspend()
        self.db.execute("""UPDATE worker_assignments
          SET status='revoked',ended_at=150 WHERE id='a'""")
        self.db.execute("""UPDATE quota_leases
          SET status='revoked',closed_at=150 WHERE id='stream-1'""")
        self.db.execute("""UPDATE subscription_credentials
          SET status='revoked',revoked_at=150 WHERE id='credential-1'""")
        self.db.execute("""INSERT INTO audit_logs(
          id,actor_user_id,action,target_type,target_id,reason,metadata_json,created_at
        ) VALUES('suspend-audit','u1','subscriptions.suspend','subscription','s',
          'Operator requested suspension','{"idempotency_key":"suspend-1"}',150)""")
        with self.assertRaisesRegex(sqlite3.IntegrityError,"subscription_suspend_reserved_bytes_mismatch"):
            self.db.execute("""UPDATE subscriptions
              SET status='suspended',reserved_bytes=0,updated_at=150 WHERE id='s'""")

    def test_reactivation_reconciles_held_reservation_not_remaining_bytes(self):
        self.suspend_stream_with_held_reservation()
        with self.assertRaisesRegex(sqlite3.IntegrityError,
                                    "subscription_reactivation_reserved_bytes_mismatch"):
            self.db.execute("""UPDATE subscriptions
              SET status='active',reserved_bytes=0,updated_at=200 WHERE id='s'""")

    def test_final_watermark_requires_exact_upload_download_totals(self):
        self.issue_stream()
        self.insert_batch(0,10,20)
        with self.assertRaises(sqlite3.IntegrityError):
            self.watermark(up=11,down=20)
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],970)



class UnifiedQuotaReservationV3MigrationTests(UnifiedQuotaReservationV3Tests):
    """Run the same behavioral suite against the actual additive migration 0009."""

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys=ON")
        files = sorted(
            p for p in MIGRATIONS.glob("[0-9][0-9][0-9][0-9]_*.sql")
            if int(p.name[:4]) <= 9
        )
        versions = [int(p.name[:4]) for p in files]
        if versions != list(range(1, 10)):
            raise AssertionError(f"Expected migrations 0001..0009, got {versions}")
        for path in files:
            self.db.executescript(path.read_text(encoding="utf-8"))
        seed(self.db)

if __name__ == "__main__":
    unittest.main()
