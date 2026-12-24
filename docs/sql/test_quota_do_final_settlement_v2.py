from pathlib import Path
import sqlite3
import unittest


BASE_SCHEMA = Path(__file__).with_name("core-platform-schema.draft.sql")
QUOTA_V2 = Path(__file__).with_name("quota-do-final-settlement-v2.draft.sql")


class QuotaDoFinalSettlementV2Tests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(BASE_SCHEMA.read_text(encoding="utf-8"))
        self.db.executescript(QUOTA_V2.read_text(encoding="utf-8"))
        self.seed_subscription()

    def tearDown(self):
        self.db.close()

    def seed_subscription(self, quota=2000):
        db = self.db
        db.execute(
            "INSERT INTO users(id,status,created_at,updated_at) VALUES('u1','active',1,1)"
        )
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
          VALUES ('pv','p',1,2000,2592000,500000,'IRR',1,'GB','active',1)
        """)
        db.execute("""
          INSERT INTO orders
            (id,order_number,customer_user_id,status,currency_code,subtotal_irr,
             discount_irr,total_irr,idempotency_key,created_at)
          VALUES ('o','ORD-1','u1','paid','IRR',500000,0,500000,'order-u1-1',1)
        """)
        db.execute("""
          INSERT INTO order_items
            (id,order_id,customer_user_id,product_id,product_version_id,snapshot_title,
             snapshot_quota_bytes,snapshot_duration_seconds,snapshot_unit_price_irr,
             snapshot_currency_code,quantity,line_total_irr,created_at)
          VALUES ('oi','o','u1','p','pv','Basic 2000B',2000,2592000,
                  500000,'IRR',1,500000,1)
        """)
        db.execute("""
          INSERT INTO subscriptions
            (id,customer_user_id,order_item_id,status,quota_bytes,created_at,updated_at)
          VALUES ('s','u1','oi','active',?,1,1)
        """, (quota,))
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
          VALUES ('a','s','w','ac',1,'active','normal','assign-1',1)
        """)
        db.commit()

    def issue_do_grant(self, grant_id="g1", granted=1000, cutoff=120):
        self.db.execute("""
          INSERT INTO quota_leases (
            id,subscription_id,assignment_id,worker_id,granted_bytes,
            consumed_reported_bytes,remaining_bytes,status,idempotency_key,
            issued_at,expires_at,reporting_mode,session_id,source_instance_id,
            measurement_epoch,reporting_cutoff_at,reporting_state,
            reservation_state,reservation_held_bytes
          ) VALUES (
            ?, 's','a','w',?,0,?,'active',?,10,100,
            'quota_do_final','session-1','source-1','epoch-1',?,
            'pending','held',?
          )
        """, (grant_id, granted, granted, "lease-key-" + grant_id,
              cutoff, granted))

    def insert_settlement_event(self, inbox_id="inbox-g1", event_id=1,
                                payload_hash="a" * 64, ledger_id="ledger-1",
                                aggregate_id="g1"):
        self.db.execute("""
          INSERT INTO quota_event_inbox (
            id,ledger_id,event_id,event_type,schema_version,subscription_id,
            aggregate_id,idempotency_key,payload_hash,payload_json,status,received_at
          ) VALUES (?, ?, ?, 'quota.grant.settled',2,'s',?,?,?,?,'received',70)
        """, (inbox_id, ledger_id, event_id, aggregate_id,
              f"quota-ledger:{ledger_id}:event:{event_id}",
              payload_hash, '{"schemaVersion":2,"eventType":"quota.grant.settled"}'))

    def settle(self, grant_id="g1", inbox_id="inbox-g1", report_id="report-1",
               up=20, down=30, observed=50, settled=60, received=70,
               payload_hash="a" * 64):
        self.db.execute("""
          INSERT INTO quota_grant_settlements (
            grant_id,inbox_id,subscription_id,assignment_id,worker_id,
            session_id,source_instance_id,measurement_epoch,report_id,
            bytes_up,bytes_down,reported_bytes,observed_at,settled_at,
            received_at,payload_hash
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, (grant_id,inbox_id,"s","a","w","session-1","source-1",
              "epoch-1",report_id,up,down,up+down,observed,settled,
              received,payload_hash))

    def test_schema_adds_explicit_modes_inbox_settlement_and_release_tables(self):
        names = {r[0] for r in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "quota_event_inbox","quota_event_conflicts",
            "quota_grant_settlements","quota_reservation_releases"
        }.issubset(names))
        columns = {r[1] for r in self.db.execute("PRAGMA table_info(quota_leases)")}
        self.assertTrue({
            "reporting_mode","session_id","source_instance_id","measurement_epoch",
            "reporting_cutoff_at","reporting_state","reservation_state",
            "reservation_held_bytes","reservation_released_at"
        }.issubset(columns))

    def test_grant_issue_reserves_once_and_requires_complete_identity(self):
        self.issue_do_grant()
        self.assertEqual(self.db.execute(
            "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],1000)
        self.assertEqual(self.db.execute(
            "SELECT reservation_held_bytes FROM quota_leases WHERE id='g1'"
        ).fetchone()[0],1000)

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_leases (
                id,subscription_id,assignment_id,worker_id,granted_bytes,
                consumed_reported_bytes,remaining_bytes,status,idempotency_key,
                issued_at,expires_at,reporting_mode,reporting_state,
                reservation_state,reservation_held_bytes
              ) VALUES (
                'bad','s','a','w',100,0,100,'active','bad-key',10,100,
                'quota_do_final','pending','held',100
              )
            """)
        self.assertEqual(self.db.execute(
            "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],1000)

    def test_unsupported_stream_mode_fails_closed_in_this_isolated_draft(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_leases (
                id,subscription_id,assignment_id,worker_id,granted_bytes,
                consumed_reported_bytes,remaining_bytes,status,idempotency_key,
                issued_at,expires_at,reporting_mode
              ) VALUES ('stream-lease','s','a','w',100,0,100,'active',
                        'stream-key',10,100,'data_plane_stream')
            """)
        self.assertEqual(self.db.execute(
            "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],0)

    def test_failed_issue_batch_rolls_back_inbox_and_reservation(self):
        self.db.execute("BEGIN")
        self.db.execute("""
          INSERT INTO quota_event_inbox (
            id,ledger_id,event_id,event_type,schema_version,subscription_id,
            aggregate_id,idempotency_key,payload_hash,payload_json,status,received_at
          ) VALUES (
            'issue-rollback','ledger-rollback',1,'quota.grant.issued',2,'s',
            'g-rollback','quota-ledger:ledger-rollback:event:1',?,
            '{"schemaVersion":2,"eventType":"quota.grant.issued"}','received',70
          )
        """, ("d"*64,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_leases (
                id,subscription_id,assignment_id,worker_id,granted_bytes,
                consumed_reported_bytes,remaining_bytes,status,idempotency_key,
                issued_at,expires_at,reporting_mode,reporting_state,
                reservation_state,reservation_held_bytes
              ) VALUES (
                'g-rollback','s','a','w',100,0,100,'active','rollback-key',
                10,100,'quota_do_final','pending','held',100
              )
            """)
        self.db.rollback()
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM quota_event_inbox WHERE id='issue-rollback'"
        ).fetchone()[0],0)
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM quota_leases WHERE id='g-rollback'"
        ).fetchone()[0],0)
        self.assertEqual(self.db.execute(
            "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0],0)

    def test_partial_final_settlement_releases_unused_reservation_and_books_actual_usage(self):
        self.issue_do_grant()
        self.insert_settlement_event()
        self.settle()

        self.assertEqual(self.db.execute(
            "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(50,0))
        self.assertEqual(self.db.execute("""
          SELECT consumed_reported_bytes,remaining_bytes,status,reporting_state,
                 reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='g1'
        """).fetchone(),(50,0,"exhausted","finalized","released",0))
        self.assertEqual(self.db.execute("""
          SELECT released_bytes,reason FROM quota_reservation_releases
        """).fetchone(),(950,"quota_do_settlement_unused"))
        self.assertEqual(self.db.execute(
            "SELECT status FROM quota_event_inbox WHERE id='inbox-g1'"
        ).fetchone()[0],"applied")

    def test_full_consumption_has_no_unused_release_record(self):
        self.issue_do_grant()
        self.insert_settlement_event()
        self.settle(up=400,down=600)
        self.assertEqual(self.db.execute(
            "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(1000,0))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM quota_reservation_releases"
        ).fetchone()[0],0)

    def test_late_settlement_preserves_expired_or_revoked_access_state(self):
        for terminal in ("expired","revoked"):
            grant_id="g-" + terminal
            self.issue_do_grant(grant_id=grant_id)
            self.db.execute("""
              UPDATE quota_leases SET status=?,closed_at=105
               WHERE id=?
            """, (terminal,grant_id))
            inbox_id="inbox-" + terminal
            self.insert_settlement_event(inbox_id=inbox_id,
                event_id=2 if terminal == "expired" else 3,
                aggregate_id=grant_id)
            self.settle(grant_id=grant_id,inbox_id=inbox_id,
                report_id="report-" + terminal)
            row=self.db.execute("""
              SELECT status,remaining_bytes,reporting_state,reservation_state
                FROM quota_leases WHERE id=?
            """,(grant_id,)).fetchone()
            self.assertEqual(row,(terminal,0,"finalized","released"))
            self.assertEqual(self.db.execute(
                "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
            ).fetchone()[0],0)

    def test_settlement_rejects_identity_or_reporting_window_mismatch_without_side_effects(self):
        self.issue_do_grant()
        self.insert_settlement_event()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_grant_settlements (
                grant_id,inbox_id,subscription_id,assignment_id,worker_id,
                session_id,source_instance_id,measurement_epoch,report_id,
                bytes_up,bytes_down,reported_bytes,observed_at,settled_at,
                received_at,payload_hash
              ) VALUES (
                'g1','inbox-g1','s','a','w','wrong-session','source-1',
                'epoch-1','report-bad',20,30,50,50,60,70,?
              )
            """, ("a"*64,))
        self.assertEqual(self.db.execute(
            "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(0,1000))
        self.assertEqual(self.db.execute(
            "SELECT status FROM quota_event_inbox WHERE id='inbox-g1'"
        ).fetchone()[0],"received")

    def test_settlement_after_reporting_cutoff_is_rejected(self):
        self.issue_do_grant(cutoff=120)
        self.insert_settlement_event()
        with self.assertRaises(sqlite3.IntegrityError):
            self.settle(received=121)
        self.assertEqual(self.db.execute(
            "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(0,1000))

    def test_subscription_quota_race_fails_closed_and_keeps_reservation(self):
        self.issue_do_grant()
        self.insert_settlement_event()
        # Simulate another valid accounting path consuming headroom after this grant.
        self.db.execute("UPDATE subscriptions SET used_bytes=1990 WHERE id='s'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.settle()
        self.assertEqual(self.db.execute(
            "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(1990,1000))
        self.assertEqual(self.db.execute(
            "SELECT status FROM quota_event_inbox WHERE id='inbox-g1'"
        ).fetchone()[0],"received")

    def test_same_event_key_cannot_be_reused_with_different_event(self):
        self.insert_settlement_event()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_event_inbox (
                id,ledger_id,event_id,event_type,schema_version,subscription_id,
                aggregate_id,idempotency_key,payload_hash,payload_json,status,received_at
              ) VALUES (
                'inbox-conflict','ledger-1',1,'quota.grant.issued',2,'s','g1',
                'different-key',?, '{"schemaVersion":2}', 'received',71
              )
            """, ("b"*64,))

    def test_inbox_payload_is_immutable_and_issue_event_requires_lease(self):
        self.db.execute("""
          INSERT INTO quota_event_inbox (
            id,ledger_id,event_id,event_type,schema_version,subscription_id,
            aggregate_id,idempotency_key,payload_hash,payload_json,status,received_at
          ) VALUES (
            'issue-inbox','ledger-1',8,'quota.grant.issued',2,'s','g1',
            'quota-ledger:ledger-1:event:8',?,'{"schemaVersion":2,"eventType":"quota.grant.issued"}',
            'received',70
          )
        """, ("c"*64,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_inbox SET status='applied',processed_at=80
               WHERE id='issue-inbox'
            """)
        self.issue_do_grant()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_inbox SET payload_json='{"tampered":true}'
               WHERE id='issue-inbox'
            """)
        self.db.execute("""
          UPDATE quota_event_inbox SET status='applied',processed_at=80
           WHERE id='issue-inbox'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_inbox SET status='received',processed_at=NULL
               WHERE id='issue-inbox'
            """)

    def test_data_plane_usage_batches_cannot_claim_a_do_final_lease(self):
        self.issue_do_grant()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO usage_batches (
                id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
                sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
                received_at,idempotency_key,payload_hash,integrity_status
              ) VALUES (
                'ub','batch','s','a','w','g1',1,10,20,30,50,60,
                'usage-idem','hash','received'
              )
            """)
        self.assertEqual(self.db.execute(
            "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(),(0,1000))

    def test_settlement_rows_are_immutable(self):
        self.issue_do_grant()
        self.insert_settlement_event()
        self.settle()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_grant_settlements SET report_id='rewritten'
               WHERE grant_id='g1'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM quota_grant_settlements WHERE grant_id='g1'")

    def test_event_ids_are_scoped_by_stable_ledger_id(self):
        self.insert_settlement_event(ledger_id="ledger-a",event_id=1,
                                     inbox_id="inbox-a",payload_hash="a"*64)
        self.insert_settlement_event(ledger_id="ledger-b",event_id=1,
                                     inbox_id="inbox-b",payload_hash="b"*64)
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM quota_event_inbox WHERE event_id=1"
        ).fetchone()[0],2)


if __name__ == "__main__":
    unittest.main()
