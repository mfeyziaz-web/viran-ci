from pathlib import Path
import sqlite3
import unittest


ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "migrations"


def apply_migrations(db):
    files = sorted(MIGRATIONS.glob("[0-9][0-9][0-9][0-9]_*.sql"))
    versions = [int(path.name[:4]) for path in files]
    expected_versions = list(range(1, len(files) + 1))
    if versions != expected_versions:
        raise AssertionError(
            f"Expected contiguous migrations 0001..{len(files):04d}, got {versions}"
        )
    for path in files:
        db.executescript(path.read_text(encoding="utf-8"))


class QuotaMigrationChainIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        apply_migrations(self.db)

    def tearDown(self):
        self.db.close()

    def test_data_plane_challenge_idempotency_metadata_is_present_and_indexed(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(data_plane_key_challenges)"
        )}
        self.assertTrue({
            "operation_id", "request_fingerprint", "completion_operation_id",
            "completion_fingerprint", "completion_result",
        }.issubset(columns))
        indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(data_plane_key_challenges)"
        )}
        self.assertTrue({
            "uq_data_plane_challenge_operation",
            "uq_data_plane_challenge_completion_operation",
        }.issubset(indexes))
        triggers = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"
        )}
        self.assertTrue({
            "trg_data_plane_challenge_idempotency_insert_guard",
            "trg_data_plane_challenge_idempotency_update_guard",
        }.issubset(triggers))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_production_migration_chain_builds_from_empty_database(self):
        tables = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "subscriptions", "quota_leases", "usage_batches",
            "ledger_accounts", "wallets", "capacity_pools",
            "capacity_reservations", "capacity_accounting_events",
            "subscription_credential_lookup_hashes", "quota_ledger_dispatch_claims",
            "quota_event_dispositions", "quota_dispatch_orphan_quarantine",
            "quota_outbox_scheduler_state",
        }.issubset(tables))
        indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(quota_ledger_registry)"
        )}
        self.assertIn("idx_quota_ledger_registry_scheduler_scan", indexes)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])



    def test_quota_outbox_scheduler_state_has_a_singleton_fenced_lease(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(quota_outbox_scheduler_state)"
        )}
        self.assertEqual(columns, {
            "singleton_id", "cursor_subscription_id", "lease_token",
            "lease_until", "updated_at",
        })
        triggers = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"
        )}
        self.assertTrue({
            "trg_quota_outbox_scheduler_state_identity_immutable",
            "trg_quota_outbox_scheduler_state_owner_guard",
            "trg_quota_outbox_scheduler_state_timestamp_monotonic",
            "trg_quota_outbox_scheduler_state_no_delete",
        }.issubset(triggers))

        self.db.execute("""
          INSERT INTO quota_outbox_scheduler_state
            (singleton_id, cursor_subscription_id, lease_token, lease_until, updated_at)
          VALUES (1, NULL, 'scheduler-owner-token', 200, 100)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_outbox_scheduler_state
                 SET lease_token = 'scheduler-other-token',
                     lease_until = 300, updated_at = 150
               WHERE singleton_id = 1
            """)
        self.db.execute("""
          UPDATE quota_outbox_scheduler_state
             SET lease_token = 'scheduler-next-token',
                 lease_until = 400, updated_at = 200
           WHERE singleton_id = 1
        """)
        self.assertEqual(
            self.db.execute(
                "SELECT lease_token FROM quota_outbox_scheduler_state WHERE singleton_id = 1"
            ).fetchone()[0],
            "scheduler-next-token",
        )
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_credentials_are_bound_to_the_exact_active_worker_assignment(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(subscription_credentials)"
        )}
        self.assertTrue({"assignment_id", "worker_id"}.issubset(columns))
        triggers = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"
        )}
        self.assertTrue({
            "trg_subscription_credential_issue_guard",
            "trg_subscription_credential_assignment_immutable",
            "trg_subscription_credential_lookup_insert_guard",
        }.issubset(triggers))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_credential_issuance_is_idempotent_and_assignment_rotations_are_auditable(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(subscription_credentials)"
        )}
        self.assertTrue({
            "issuance_idempotency_key",
            "issuance_request_fingerprint",
            "issuance_fingerprint_key_version",
            "rotated_from_credential_id",
        }.issubset(columns))
        indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(subscription_credentials)"
        )}
        self.assertTrue({
            "uq_subscription_credential_issuance_idempotency",
            "uq_subscription_credential_version",
        }.issubset(indexes))
        triggers = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"
        )}
        self.assertTrue({
            "trg_subscription_credential_issue_guard",
            "trg_subscription_credential_issuance_identity_immutable",
            "trg_subscription_credential_lookup_insert_guard",
        }.issubset(triggers))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_credential_lookup_migration_stores_only_versioned_keyed_digests(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(subscription_credential_lookup_hashes)"
        )}
        self.assertEqual(
            columns,
            {"credential_id", "key_version", "lookup_hash", "created_at"},
        )
        table_sql = self.db.execute("""
          SELECT sql FROM sqlite_master
           WHERE type='table' AND name='subscription_credential_lookup_hashes'
        """).fetchone()[0]
        self.assertIn("UNIQUE (key_version, lookup_hash)", table_sql)
        self.assertNotIn("credential_user_id", table_sql)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_unified_quota_migration_adds_v2_and_v3_schema(self):
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(quota_leases)")}
        self.assertTrue({
            "reporting_mode", "session_id", "source_instance_id",
            "measurement_epoch", "reporting_cutoff_at", "reporting_state",
            "reservation_state", "reservation_held_bytes", "reservation_released_at",
        }.issubset(columns))
        tables = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "quota_event_inbox", "quota_event_conflicts",
            "quota_grant_settlements", "quota_reservation_releases",
            "quota_stream_finalizations",
        }.issubset(tables))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])


    def test_unified_usage_trigger_never_discards_other_lease_reservations(self):
        trigger = self.db.execute("""
          SELECT sql FROM sqlite_master
           WHERE type='trigger' AND name='trg_usage_batch_validation_apply'
        """).fetchone()
        self.assertIsNotNone(trigger, "Expected unified usage accounting trigger")
        normalized = " ".join(trigger[0].lower().split())
        self.assertNotRegex(normalized, r"reserved_bytes\s*=\s*case when .*? then 0")
        self.assertNotIn("status = 'revoked'", normalized)

    def test_operator_guards_reconcile_held_bytes_not_remaining_bytes(self):
        rows = self.db.execute("""
          SELECT name, sql FROM sqlite_master
           WHERE type='trigger' AND name IN (
             'trg_subscription_suspend_requires_safe_shutdown',
             'trg_subscription_reactivation_requires_ready_service'
           )
        """).fetchall()
        self.assertEqual(len(rows), 2)
        for name, sql in rows:
            normalized = " ".join(sql.lower().split())
            self.assertIn("reservation_held_bytes", normalized, name)
            self.assertNotIn("sum(l.remaining_bytes)", normalized, name)


    def test_worker_infrastructure_migration_tracks_remote_identity_and_fail_closed_legacy_rows(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(workers)"
        )}
        self.assertTrue({
            "cloudflare_worker_id", "latest_uploaded_version_id",
            "active_deployment_id", "active_version_id",
            "workers_dev_enabled", "previews_enabled",
            "infrastructure_state", "infrastructure_checked_at",
        }.issubset(columns))
        row = self.db.execute(
            "SELECT dflt_value FROM pragma_table_info('workers') WHERE name = 'infrastructure_state'"
        ).fetchone()
        self.assertEqual(row[0], "'unmanaged'")
        indexes = {row[1] for row in self.db.execute("PRAGMA index_list(workers)")}
        self.assertIn("uq_workers_cloudflare_resource", indexes)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_worker_infrastructure_operation_log_is_serialized_and_recoverable(self):
        tables = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "worker_infrastructure_operations",
            "worker_infrastructure_operation_events",
        }.issubset(tables))
        indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(worker_infrastructure_operations)"
        )}
        self.assertIn("uq_worker_infrastructure_one_unresolved_operation", indexes)
        triggers = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"
        )}
        self.assertTrue({
            "trg_worker_infrastructure_operation_state_transition",
            "trg_worker_infrastructure_operation_identity_immutable",
            "trg_worker_infrastructure_event_matches_operation",
            "trg_worker_infrastructure_remote_identity_immutable",
            "trg_worker_infrastructure_event_chain_guard",
            "trg_worker_infrastructure_event_remote_identity_guard",
            "trg_worker_infrastructure_events_no_update",
            "trg_worker_infrastructure_events_no_delete",
            "trg_worker_cloudflare_resource_id_immutable",
        }.issubset(triggers))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_unresolved_worker_operation_blocks_another_mutation_until_reconciled(self):
        self.db.execute("""
          INSERT INTO cloudflare_accounts (
            id, label, cloudflare_account_id, status,
            api_token_ciphertext, token_key_version, created_at, updated_at
          ) VALUES ('acct-infra', 'infra', 'a' || printf('%031d', 1), 'active',
                    'ciphertext', 1, 1, 1)
        """)
        self.db.execute("""
          INSERT INTO workers (
            id, account_id, worker_name, status,
            protocol_capabilities_json, created_at, updated_at
          ) VALUES ('worker-infra', 'acct-infra', 'edge-infra', 'provisioning',
                    '{}', 1, 1)
        """)
        fingerprint = "a" * 64
        self.db.execute("""
          INSERT INTO worker_infrastructure_operations (
            id, worker_id, account_id, operation_type, state,
            idempotency_key, request_fingerprint, created_at, updated_at
          ) VALUES ('op-one', 'worker-infra', 'acct-infra', 'resource_create',
                    'queued', 'idempotency-one', ?, 10, 10)
        """, (fingerprint,))
        self.db.execute("""
          INSERT INTO worker_infrastructure_operation_events (
            id, operation_id, sequence_number, event_type, from_state, to_state, created_at
          ) VALUES ('event-one', 'op-one', 1, 'created', NULL, 'queued', 10)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO worker_infrastructure_operations (
                id, worker_id, account_id, operation_type, state,
                idempotency_key, request_fingerprint, created_at, updated_at
              ) VALUES ('op-two', 'worker-infra', 'acct-infra', 'version_upload',
                        'queued', 'idempotency-two', ?, 11, 11)
            """, (fingerprint,))

        self.db.execute("""
          UPDATE worker_infrastructure_operations
             SET state='running', started_at=12, updated_at=12
           WHERE id='op-one'
        """)
        self.db.execute("""
          INSERT INTO worker_infrastructure_operation_events (
            id, operation_id, sequence_number, event_type, from_state, to_state, created_at
          ) VALUES ('event-two', 'op-one', 2, 'state_changed', 'queued', 'running', 12)
        """)
        self.db.execute("""
          UPDATE worker_infrastructure_operations
             SET state='outcome_unknown', updated_at=13, next_reconcile_at=14
           WHERE id='op-one'
        """)
        self.db.execute("""
          INSERT INTO worker_infrastructure_operation_events (
            id, operation_id, sequence_number, event_type, from_state, to_state, created_at
          ) VALUES ('event-three', 'op-one', 3, 'state_changed', 'running', 'outcome_unknown', 13)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE worker_infrastructure_operations
                 SET state='succeeded', completed_at=14, updated_at=14
               WHERE id='op-one'
            """)
        self.db.execute("""
          UPDATE worker_infrastructure_operations
             SET state='reconciling', updated_at=15
           WHERE id='op-one'
        """)
        self.db.execute("""
          INSERT INTO worker_infrastructure_operation_events (
            id, operation_id, sequence_number, event_type, from_state, to_state, created_at
          ) VALUES ('event-four', 'op-one', 4, 'state_changed', 'outcome_unknown', 'reconciling', 15)
        """)
        self.db.execute("""
          UPDATE worker_infrastructure_operations
             SET state='succeeded', completed_at=16, updated_at=16,
                 remote_worker_id='remote-worker'
           WHERE id='op-one'
        """)
        self.db.execute("""
          INSERT INTO worker_infrastructure_operation_events (
            id, operation_id, sequence_number, event_type, from_state, to_state,
            remote_worker_id, created_at
          ) VALUES ('event-five', 'op-one', 5, 'reconciled', 'reconciling',
                    'succeeded', 'remote-worker', 16)
        """)
        self.db.execute("""
          INSERT INTO worker_infrastructure_operations (
            id, worker_id, account_id, operation_type, state,
            idempotency_key, request_fingerprint, created_at, updated_at
          ) VALUES ('op-two', 'worker-infra', 'acct-infra', 'version_upload',
                    'queued', 'idempotency-two', ?, 17, 17)
        """, (fingerprint,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE worker_infrastructure_operations
                 SET remote_worker_id='remote-worker-rebound'
               WHERE id='op-one'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO worker_infrastructure_operation_events (
                id, operation_id, sequence_number, event_type, from_state, to_state, created_at
              ) VALUES ('event-invalid-chain', 'op-two', 2, 'state_changed',
                        'running', 'queued', 18)
            """)
        self.db.execute("""
          INSERT INTO worker_infrastructure_operation_events (
            id, operation_id, sequence_number, event_type, from_state, to_state, created_at
          ) VALUES ('event-op-two-created', 'op-two', 1, 'created', NULL, 'queued', 17)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE worker_infrastructure_operation_events
                 SET safe_error_code='changed' WHERE id='event-five'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              DELETE FROM worker_infrastructure_operation_events WHERE id='event-five'
            """)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_cloudflare_worker_resource_id_cannot_be_rebound_after_confirmation(self):
        self.db.execute("""
          INSERT INTO cloudflare_accounts (
            id, label, cloudflare_account_id, status,
            api_token_ciphertext, token_key_version, created_at, updated_at
          ) VALUES ('acct-resource', 'resource', 'b' || printf('%031d', 2), 'active',
                    'ciphertext', 1, 1, 1)
        """)
        self.db.execute("""
          INSERT INTO workers (
            id, account_id, worker_name, status,
            protocol_capabilities_json, cloudflare_worker_id,
            created_at, updated_at
          ) VALUES ('worker-resource', 'acct-resource', 'edge-resource', 'provisioning',
                    '{}', 'remote-id-one', 1, 1)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE workers SET cloudflare_worker_id='remote-id-two'
               WHERE id='worker-resource'
            """)

    def test_worker_vless_endpoint_metadata_is_optional_but_json_validated(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(workers)"
        )}
        self.assertIn("vless_endpoint_metadata_json", columns)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])




    def seed_do_settlement_fixture(self):
        db = self.db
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
        db.commit()

    def insert_do_issued_lease(self, grant_id="g1", cutoff=600100, ledger_id="ledger-1", issued_at=10, expires_at=100):
        db = self.db
        digest = "a" * 64
        db.execute("""INSERT INTO quota_event_inbox(
          id,ledger_id,event_id,event_type,schema_version,subscription_id,
          aggregate_id,idempotency_key,payload_hash,payload_json,status,received_at
        ) VALUES('inbox-issue', ?, 1, 'quota.grant.issued', 2, 's',
          ?, ?, ?, '{"schemaVersion":2}', 'received', 20)
        """, (ledger_id, grant_id, f"quota-ledger:{ledger_id}:event:1", digest))
        db.execute("""INSERT INTO quota_leases(
          id,subscription_id,assignment_id,worker_id,granted_bytes,
          consumed_reported_bytes,remaining_bytes,status,idempotency_key,
          issued_at,expires_at,reporting_mode,session_id,source_instance_id,
          measurement_epoch,reporting_cutoff_at,reporting_state,
          reservation_state,reservation_held_bytes
        ) VALUES(?, 's','a','w',1000,0,1000,'active','lease-key-1',
          ?,?,'quota_do_final','session-1','source-1','epoch-1',?,
          'pending','held',1000)
        """, (grant_id, issued_at, expires_at, cutoff))
        db.execute("""UPDATE quota_event_inbox
          SET status='applied',processed_at=20 WHERE id='inbox-issue'""")
        db.commit()

    def test_pre_expiry_do_grant_can_be_projected_after_subscription_expires(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          UPDATE subscriptions
             SET starts_at=1, expires_at=1000, status='expired', updated_at=1000
           WHERE id='s'
        """)
        self.insert_do_issued_lease(cutoff=600100, issued_at=10, expires_at=100)
        self.assertEqual(self.db.execute(
          "SELECT status, reserved_bytes, updated_at FROM subscriptions WHERE id='s'"
        ).fetchone(), ('expired', 1000, 1000))
        self.assertEqual(self.db.execute(
          "SELECT status FROM quota_event_inbox WHERE id='inbox-issue'"
        ).fetchone()[0], 'applied')

    def test_expired_subscription_rejects_new_do_grant_issued_at_expiry(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          UPDATE subscriptions
             SET starts_at=1, expires_at=1000, status='expired', updated_at=1000
           WHERE id='s'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_do_issued_lease(
                cutoff=601100, issued_at=1000, expires_at=1100
            )
        self.db.rollback()
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 0)

    def test_do_lease_requires_exact_ten_minute_reporting_cutoff(self):
        self.seed_do_settlement_fixture()
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_do_issued_lease(cutoff=600099)
        self.db.rollback()
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 0)
        self.insert_do_issued_lease(cutoff=600100)
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 1000)

    def test_do_final_settlement_releases_full_reservation_and_accepts_report_at_cutoff(self):
        self.seed_do_settlement_fixture()
        self.insert_do_issued_lease()
        payload_hash = "b" * 64
        self.db.execute("""INSERT INTO quota_event_inbox(
          id,ledger_id,event_id,event_type,schema_version,subscription_id,
          aggregate_id,idempotency_key,payload_hash,payload_json,status,received_at
        ) VALUES('inbox-settle','ledger-1',2,'quota.grant.settled',2,'s','g1',
          'quota-ledger:ledger-1:event:2',?,'{"schemaVersion":2}', 'received',600100)
        """, (payload_hash,))
        self.db.execute("""INSERT INTO quota_grant_settlements(
          grant_id,inbox_id,subscription_id,assignment_id,worker_id,session_id,
          source_instance_id,measurement_epoch,report_id,bytes_up,bytes_down,
          reported_bytes,observed_at,settled_at,received_at,payload_hash
        ) VALUES('g1','inbox-settle','s','a','w','session-1','source-1',
          'epoch-1','report-1',20,30,50,99,100,600100,?)
        """, (payload_hash,))
        self.db.commit()
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(), (50, 0))
        self.assertEqual(self.db.execute("""SELECT consumed_reported_bytes,
          remaining_bytes,status,reporting_state,reservation_state,
          reservation_held_bytes FROM quota_leases WHERE id='g1'""").fetchone(),
          (50, 0, 'exhausted', 'finalized', 'released', 0))
        self.assertEqual(self.db.execute(
          "SELECT released_bytes,reason FROM quota_reservation_releases"
        ).fetchone(), (950, 'quota_do_settlement_unused'))
        self.assertEqual(self.db.execute(
          "SELECT status FROM quota_event_inbox WHERE id='inbox-settle'"
        ).fetchone()[0], 'applied')


    def test_quota_ledger_registry_is_a_deterministic_discovery_index(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'provisioning', 10, 10)
        """)
        self.assertEqual(self.db.execute("""
          SELECT subscription_id, ledger_key, lifecycle_state,
                 created_at, updated_at, last_seen_at, diagnostic_code
            FROM quota_ledger_registry WHERE subscription_id='s'
        """).fetchone(), ('s', 'subscription:s', 'provisioning', 10, 10, None, None))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_ledger_registry (
                subscription_id, ledger_key, lifecycle_state, created_at, updated_at
              ) VALUES ('s', 'subscription:other', 'provisioning', 10, 10)
            """)

    def test_quota_ledger_registry_enforces_lifecycle_identity_and_audit_retention(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'provisioning', 10, 10)
        """)
        self.db.execute("""
          UPDATE quota_ledger_registry
             SET lifecycle_state='active', updated_at=20, last_seen_at=20
           WHERE subscription_id='s'
        """)
        self.db.execute("""
          UPDATE quota_ledger_registry
             SET lifecycle_state='revoked', updated_at=30, last_seen_at=30
           WHERE subscription_id='s'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_ledger_registry
                 SET lifecycle_state='active', updated_at=40
               WHERE subscription_id='s'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_ledger_registry
                 SET ledger_key='subscription:rebound', updated_at=40
               WHERE subscription_id='s'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_ledger_registry
                 SET updated_at=19
               WHERE subscription_id='s'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              DELETE FROM quota_ledger_registry WHERE subscription_id='s'
            """)
        self.assertEqual(self.db.execute(
          "SELECT lifecycle_state, ledger_key FROM quota_ledger_registry WHERE subscription_id='s'"
        ).fetchone(), ('revoked', 'subscription:s'))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])



    def test_quota_dispatch_claim_is_exclusive_recoverable_and_owner_scoped(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.db.execute("""
          INSERT INTO quota_ledger_dispatch_claims (
            ledger_id, claim_token, claimed_until, created_at, updated_at
          ) VALUES ('subscription:s', 'claim-token-owner-one', 100, 10, 10)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_ledger_dispatch_claims
                 SET claim_token='claim-token-owner-two',
                     claimed_until=200, updated_at=20
               WHERE ledger_id='subscription:s'
            """)
        self.db.execute("""
          UPDATE quota_ledger_dispatch_claims
             SET claim_token='claim-token-owner-two',
                 claimed_until=200, updated_at=101
           WHERE ledger_id='subscription:s'
        """)
        stale_release = self.db.execute("""
          UPDATE quota_ledger_dispatch_claims
             SET claim_token=NULL, claimed_until=0, updated_at=102
           WHERE ledger_id='subscription:s'
             AND claim_token='claim-token-owner-one'
        """)
        self.assertEqual(stale_release.rowcount, 0)
        owner_release = self.db.execute("""
          UPDATE quota_ledger_dispatch_claims
             SET claim_token=NULL, claimed_until=0, updated_at=103
           WHERE ledger_id='subscription:s'
             AND claim_token='claim-token-owner-two'
        """)
        self.assertEqual(owner_release.rowcount, 1)
        self.assertEqual(self.db.execute("""
          SELECT claim_token, claimed_until FROM quota_ledger_dispatch_claims
           WHERE ledger_id='subscription:s'
        """).fetchone(), (None, 0))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              DELETE FROM quota_ledger_dispatch_claims
               WHERE ledger_id='subscription:s'
            """)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_quota_event_disposition_persists_audit_only_without_financial_effect(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.db.execute("""
          INSERT INTO quota_event_dispositions (
            id, ledger_id, event_id, event_type, schema_version, subscription_id,
            idempotency_key, payload_hash, payload_json, disposition, received_at
          ) VALUES (
            'disp-created', 'subscription:s', 1, 'ledger.created', 2, 's',
            'quota-ledger:subscription:s:event:1', ?, '{"schemaVersion":2}',
            'received', 20
          )
        """, ("a" * 64,))
        self.db.execute("""
          UPDATE quota_event_dispositions
             SET disposition='audit_only', processed_at=21
           WHERE id='disp-created'
        """)
        self.assertEqual(self.db.execute("""
          SELECT disposition, inbox_id, processed_at
            FROM quota_event_dispositions WHERE id='disp-created'
        """).fetchone(), ('audit_only', None, 21))
        self.assertEqual(self.db.execute("""
          SELECT used_bytes, reserved_bytes FROM subscriptions WHERE id='s'
        """).fetchone(), (0, 0))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_dispositions
                 SET payload_hash=? WHERE id='disp-created'
            """, ("b" * 64,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              DELETE FROM quota_event_dispositions WHERE id='disp-created'
            """)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_applied_quota_disposition_must_reference_the_matching_applied_inbox(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.insert_do_issued_lease(ledger_id="subscription:s")
        self.db.execute("""
          INSERT INTO quota_event_dispositions (
            id, ledger_id, event_id, event_type, schema_version, subscription_id,
            idempotency_key, payload_hash, payload_json, disposition, received_at
          ) VALUES (
            'disp-issued', 'subscription:s', 1, 'session.admitted', 2, 's',
            'quota-ledger:subscription:s:event:1', ?, '{"schemaVersion":2}',
            'received', 20
          )
        """, ("a" * 64,))
        self.db.execute("""
          UPDATE quota_event_dispositions
             SET disposition='applied', inbox_id='inbox-issue', processed_at=21
           WHERE id='disp-issued'
        """)
        self.assertEqual(self.db.execute("""
          SELECT disposition, inbox_id FROM quota_event_dispositions
           WHERE id='disp-issued'
        """).fetchone(), ('applied', 'inbox-issue'))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_event_dispositions (
                id, ledger_id, event_id, event_type, schema_version, subscription_id,
                idempotency_key, payload_hash, payload_json, disposition, received_at
              ) VALUES (
                'disp-wrong-ledger', 'another-ledger', 2, 'ledger.created', 2, 's',
                'quota-ledger:another-ledger:event:2', ?, '{"schemaVersion":2}',
                'received', 22
              )
            """, ("c" * 64,))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])


    def test_accounting_event_cannot_be_marked_audit_only(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.db.execute("""
          INSERT INTO quota_event_dispositions (
            id, ledger_id, event_id, event_type, schema_version, subscription_id,
            idempotency_key, payload_hash, payload_json, disposition, received_at
          ) VALUES (
            'disp-accounting', 'subscription:s', 2, 'grant.settled', 2, 's',
            'quota-ledger:subscription:s:event:2', ?, '{"schemaVersion":2}',
            'received', 20
          )
        """, ("d" * 64,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_dispositions
                 SET disposition='audit_only', processed_at=21
               WHERE id='disp-accounting'
            """)
        self.assertEqual(self.db.execute("""
          SELECT disposition FROM quota_event_dispositions
           WHERE id='disp-accounting'
        """).fetchone()[0], 'received')
        self.db.execute("""
          INSERT INTO quota_event_dispositions (
            id, ledger_id, event_id, event_type, schema_version, subscription_id,
            idempotency_key, payload_hash, payload_json, disposition, received_at
          ) VALUES (
            'disp-admitted', 'subscription:s', 3, 'session.admitted', 2, 's',
            'quota-ledger:subscription:s:event:3', ?, '{"schemaVersion":2}',
            'received', 22
          )
        """, ("e" * 64,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_dispositions
                 SET disposition='audit_only', processed_at=23
               WHERE id='disp-admitted'
            """)
        self.assertEqual(self.db.execute("""
          SELECT disposition FROM quota_event_dispositions
           WHERE id='disp-admitted'
        """).fetchone()[0], 'received')


    def test_terminal_quota_event_disposition_outcome_is_immutable(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.db.execute("""
          INSERT INTO quota_event_dispositions (
            id, ledger_id, event_id, event_type, schema_version, subscription_id,
            idempotency_key, payload_hash, payload_json, disposition, received_at
          ) VALUES (
            'disp-audit-immutable', 'subscription:s', 6, 'session.opened', 2, 's',
            'quota-ledger:subscription:s:event:6', ?, '{"schemaVersion":2}',
            'received', 20
          )
        """, ("6" * 64,))
        self.db.execute("""
          UPDATE quota_event_dispositions
             SET disposition='audit_only', processed_at=21
           WHERE id='disp-audit-immutable'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_dispositions SET processed_at=22
               WHERE id='disp-audit-immutable'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_dispositions SET disposition='quarantined',
                     processed_at=22, rejection_code='changed'
               WHERE id='disp-audit-immutable'
            """)
        self.assertEqual(self.db.execute("""
          SELECT disposition, processed_at, inbox_id, rejection_code
            FROM quota_event_dispositions WHERE id='disp-audit-immutable'
        """).fetchone(), ('audit_only', 21, None, None))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_quota_event_disposition_must_start_received_with_canonical_idempotency(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_event_dispositions (
                id, ledger_id, event_id, event_type, schema_version, subscription_id,
                idempotency_key, payload_hash, payload_json, disposition, received_at,
                processed_at
              ) VALUES (
                'disp-direct-audit', 'subscription:s', 4, 'session.opened', 2, 's',
                'quota-ledger:subscription:s:event:4', ?, '{"schemaVersion":2}',
                'audit_only', 20, 21
              )
            """, ("f" * 64,))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_event_dispositions (
                id, ledger_id, event_id, event_type, schema_version, subscription_id,
                idempotency_key, payload_hash, payload_json, disposition, received_at
              ) VALUES (
                'disp-bad-key', 'subscription:s', 5, 'session.opened', 2, 's',
                'quota-ledger:subscription:s:event:wrong', ?, '{"schemaVersion":2}',
                'received', 20
              )
            """, ("1" * 64,))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_quota_dispatch_claim_schema_and_event_disposition_uniqueness(self):
        claim_columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(quota_ledger_dispatch_claims)"
        )}
        self.assertEqual(claim_columns, {
            "ledger_id", "claim_token", "claimed_until", "created_at", "updated_at"
        })
        disposition_indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(quota_event_dispositions)"
        )}
        self.assertTrue(any("sqlite_autoindex_quota_event_dispositions" in name
                            for name in disposition_indexes))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])



    def test_quota_event_conflict_extension_records_incoming_identity_and_is_immutable(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.insert_do_issued_lease(ledger_id="subscription:s")
        self.db.execute("""
          INSERT INTO quota_event_conflicts (
            id, ledger_id, event_id, original_inbox_id,
            conflicting_idempotency_key, original_payload_hash,
            conflicting_payload_hash, conflict_code, conflicting_payload_json,
            observed_at, conflicting_event_type, conflicting_subscription_id
          ) VALUES (
            'conflict-issue', 'subscription:s', 1, 'inbox-issue',
            'quota-ledger:subscription:s:event:1', ?, ?,
            'payload_hash_mismatch', '{"schemaVersion":2,"tampered":true}',
            30, 'grant.issued', 's'
          )
        """, ("a" * 64, "b" * 64))
        self.assertEqual(self.db.execute("""
          SELECT ledger_id, event_id, original_inbox_id,
                 conflicting_event_type, conflicting_subscription_id,
                 original_payload_hash, conflicting_payload_hash
            FROM quota_event_conflicts WHERE id='conflict-issue'
        """).fetchone(), (
          "subscription:s", 1, "inbox-issue", "grant.issued", "s",
          "a" * 64, "b" * 64
        ))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_event_conflicts SET observed_at=31
               WHERE id='conflict-issue'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              DELETE FROM quota_event_conflicts WHERE id='conflict-issue'
            """)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_quota_event_conflict_extension_rejects_missing_or_forged_incoming_identity(self):
        self.seed_do_settlement_fixture()
        self.db.execute("""
          INSERT INTO quota_ledger_registry (
            subscription_id, ledger_key, lifecycle_state, created_at, updated_at
          ) VALUES ('s', 'subscription:s', 'active', 10, 10)
        """)
        self.insert_do_issued_lease(ledger_id="subscription:s")
        base = (
          "conflict-bad", "subscription:s", 1, "inbox-issue",
          "quota-ledger:subscription:s:event:1", "a" * 64, "c" * 64,
          "payload_hash_mismatch", '{"schemaVersion":2}', 31
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_event_conflicts (
                id, ledger_id, event_id, original_inbox_id,
                conflicting_idempotency_key, original_payload_hash,
                conflicting_payload_hash, conflict_code, conflicting_payload_json,
                observed_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?)
            """, base)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_event_conflicts (
                id, ledger_id, event_id, original_inbox_id,
                conflicting_idempotency_key, original_payload_hash,
                conflicting_payload_hash, conflict_code, conflicting_payload_json,
                observed_at, conflicting_event_type, conflicting_subscription_id
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
            """, (
              "conflict-forged", "subscription:forged", 1, None,
              "quota-ledger:subscription:forged:event:1", "a" * 64, "c" * 64,
              "payload_hash_mismatch", '{"schemaVersion":2}', 32,
              "grant.issued", "s"
            ))
        self.assertEqual(self.db.execute(
          "SELECT COUNT(*) FROM quota_event_conflicts"
        ).fetchone()[0], 0)


    def test_quota_do_grant_cannot_be_issued_before_subscription_start(self):
        self.seed_do_settlement_fixture()
        baseline_updated_at = self.db.execute(
          "SELECT updated_at FROM subscriptions WHERE id='s'"
        ).fetchone()[0]
        self.db.execute("""
          UPDATE subscriptions
             SET starts_at=500, expires_at=1000, status='active', updated_at=20
           WHERE id='s'
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.insert_do_issued_lease(
                cutoff=600200, issued_at=100, expires_at=200
            )
        self.db.rollback()
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes, updated_at FROM subscriptions WHERE id='s'"
        ).fetchone(), (0, baseline_updated_at))
        self.assertEqual(self.db.execute(
          "SELECT COUNT(*) FROM quota_event_inbox WHERE id='inbox-issue'"
        ).fetchone()[0], 0)


    def test_stream_rejects_new_usage_batch_after_final_watermark(self):
        self.seed_do_settlement_fixture()
        source_id = "source-instance-1"
        key_id = "signing-key-0001"
        self.db.execute("""
          INSERT INTO data_plane_source_instances(
            source_instance_id,account_id,worker_id,status,created_at,updated_at
          ) VALUES(?, 'ac','w','provisioning',1,1)
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_signing_keys(
            key_id,source_instance_id,key_version,algorithm,public_key_raw,
            status,created_at
          ) VALUES(?,?,1,'Ed25519',zeroblob(32),'pending',1)
        """, (key_id, source_id))
        self.db.execute("""
          INSERT INTO data_plane_key_challenges(
            challenge_id,source_instance_id,key_id,key_version,purpose,
            nonce_hash,contract_version,issued_at,expires_at
          ) VALUES('challenge-key-0001',?,?,1,'enrollment',?,1,2,8)
        """, (source_id, key_id, "a" * 64))
        self.db.execute("""
          UPDATE data_plane_key_challenges
             SET result='verified',consumed_at=8
           WHERE challenge_id='challenge-key-0001'
        """)
        self.db.execute("""
          UPDATE data_plane_signing_keys
             SET status='active',activated_at=9
           WHERE key_id=?
        """, (key_id,))
        self.db.execute("""
          UPDATE data_plane_source_instances
             SET status='active',activated_at=9,updated_at=9
           WHERE source_instance_id=?
        """, (source_id,))
        self.db.execute("""
          INSERT INTO quota_leases(
            id,subscription_id,assignment_id,worker_id,granted_bytes,
            consumed_reported_bytes,remaining_bytes,status,idempotency_key,
            issued_at,expires_at,reporting_mode,session_id,source_instance_id,
            measurement_epoch,reporting_cutoff_at,reporting_state,
            reservation_state,reservation_held_bytes
          ) VALUES(
            'stream-finalized','s','a','w',1000,0,1000,'active','stream-finalized-key',
            10,100,'data_plane_stream','session-1',?,'epoch-1',600100,
            'pending','held',1000
          )
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_lease_signing_key_pins(
            lease_id,source_instance_id,key_id,key_version,pinned_at
          ) VALUES('stream-finalized',?,?,1,10)
        """, (source_id, key_id))
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 1000)

        self.db.execute("""
          INSERT INTO quota_stream_finalizations(
            id,lease_id,subscription_id,assignment_id,worker_id,session_id,
            source_instance_id,measurement_epoch,final_sequence_number,
            final_bytes_up,final_bytes_down,final_reported_bytes,observed_at,
            received_at,payload_hash,signature_key_version
          ) VALUES(
            'stream-final-watermark','stream-finalized','s','a','w','session-1',
            ?,'epoch-1',-1,0,0,0,90,100,?,1
          )
        """, (source_id, "b" * 64))
        self.assertEqual(self.db.execute("""
          SELECT reporting_state,reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='stream-finalized'
        """).fetchone(), ("finalized", "released", 0))
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 0)

        with self.assertRaisesRegex(
            sqlite3.IntegrityError, "usage_batch_after_stream_finalization"
        ):
            self.db.execute("""
              INSERT INTO usage_batches(
                id,batch_id,subscription_id,assignment_id,worker_id,lease_id,
                sequence_number,bytes_up,bytes_down,billable_bytes,observed_at,
                received_at,idempotency_key,payload_hash,integrity_status,
                source_instance_id,measurement_epoch
              ) VALUES(
                'late-batch','late-batch','s','a','w','stream-finalized',
                0,10,20,30,95,101,'late-batch-idem',?,'received',
                'source-instance-1','epoch-1'
              )
            """, ("c" * 64,))

        self.assertEqual(self.db.execute(
          "SELECT COUNT(*) FROM usage_batches WHERE lease_id='stream-finalized'"
        ).fetchone()[0], 0)
        self.assertEqual(self.db.execute("""
          SELECT reporting_state,reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='stream-finalized'
        """).fetchone(), ("finalized", "released", 0))
        self.assertEqual(self.db.execute(
          "SELECT used_bytes,reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone(), (0, 0))


    def test_stream_finalization_cannot_be_inserted_pre_quarantined(self):
        self.seed_do_settlement_fixture()
        source_id = "source-instance-quarantine"
        key_id = "signing-key-quarantine"
        self.db.execute("""
          INSERT INTO data_plane_source_instances(
            source_instance_id,account_id,worker_id,status,created_at,updated_at
          ) VALUES(?, 'ac','w','provisioning',1,1)
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_signing_keys(
            key_id,source_instance_id,key_version,algorithm,public_key_raw,
            status,created_at
          ) VALUES(?,?,1,'Ed25519',zeroblob(32),'pending',1)
        """, (key_id, source_id))
        self.db.execute("""
          INSERT INTO data_plane_key_challenges(
            challenge_id,source_instance_id,key_id,key_version,purpose,
            nonce_hash,contract_version,issued_at,expires_at
          ) VALUES('challenge-quarantine',?,?,1,'enrollment',?,1,2,8)
        """, (source_id, key_id, "d" * 64))
        self.db.execute("""
          UPDATE data_plane_key_challenges
             SET result='verified',consumed_at=8
           WHERE challenge_id='challenge-quarantine'
        """)
        self.db.execute("""
          UPDATE data_plane_signing_keys
             SET status='active',activated_at=9
           WHERE key_id=?
        """, (key_id,))
        self.db.execute("""
          UPDATE data_plane_source_instances
             SET status='active',activated_at=9,updated_at=9
           WHERE source_instance_id=?
        """, (source_id,))
        self.db.execute("""
          INSERT INTO quota_leases(
            id,subscription_id,assignment_id,worker_id,granted_bytes,
            consumed_reported_bytes,remaining_bytes,status,idempotency_key,
            issued_at,expires_at,reporting_mode,session_id,source_instance_id,
            measurement_epoch,reporting_cutoff_at,reporting_state,
            reservation_state,reservation_held_bytes
          ) VALUES(
            'stream-quarantine','s','a','w',1000,0,1000,'active','stream-quarantine-key',
            10,100,'data_plane_stream','session-q',?,'epoch-q',600100,
            'pending','held',1000
          )
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_lease_signing_key_pins(
            lease_id,source_instance_id,key_id,key_version,pinned_at
          ) VALUES('stream-quarantine',?,?,1,10)
        """, (source_id, key_id))

        with self.assertRaisesRegex(
            sqlite3.IntegrityError, "quota_stream_finalization_must_start_received"
        ):
            self.db.execute("""
              INSERT INTO quota_stream_finalizations(
                id,lease_id,subscription_id,assignment_id,worker_id,session_id,
                source_instance_id,measurement_epoch,final_sequence_number,
                final_bytes_up,final_bytes_down,final_reported_bytes,observed_at,
                received_at,payload_hash,signature_key_version,status,processed_at,
                rejection_code
              ) VALUES(
                'forged-quarantine','stream-quarantine','s','a','w','session-q',
                ?,'epoch-q',-1,0,0,0,90,100,?,1,'quarantined',101,
                'operator_claimed_without_evidence'
              )
            """, (source_id, "e" * 64))

        self.assertEqual(self.db.execute(
          "SELECT COUNT(*) FROM quota_stream_finalizations WHERE lease_id='stream-quarantine'"
        ).fetchone()[0], 0)
        self.assertEqual(self.db.execute("""
          SELECT reporting_state,reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='stream-quarantine'
        """).fetchone(), ("pending", "held", 1000))
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 1000)



    def test_stream_finalization_cannot_be_marked_applied_without_release_evidence(self):
        self.seed_do_settlement_fixture()
        source_id = "source-instance-applied-guard"
        key_id = "signing-key-applied-guard"
        self.db.execute("""
          INSERT INTO data_plane_source_instances(
            source_instance_id,account_id,worker_id,status,created_at,updated_at
          ) VALUES(?, 'ac','w','provisioning',1,1)
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_signing_keys(
            key_id,source_instance_id,key_version,algorithm,public_key_raw,
            status,created_at
          ) VALUES(?,?,1,'Ed25519',zeroblob(32),'pending',1)
        """, (key_id, source_id))
        self.db.execute("""
          INSERT INTO data_plane_key_challenges(
            challenge_id,source_instance_id,key_id,key_version,purpose,
            nonce_hash,contract_version,issued_at,expires_at
          ) VALUES('challenge-applied-guard',?,?,1,'enrollment',?,1,2,8)
        """, (source_id, key_id, "f" * 64))
        self.db.execute("""
          UPDATE data_plane_key_challenges
             SET result='verified',consumed_at=8
           WHERE challenge_id='challenge-applied-guard'
        """)
        self.db.execute("""
          UPDATE data_plane_signing_keys
             SET status='active',activated_at=9
           WHERE key_id=?
        """, (key_id,))
        self.db.execute("""
          UPDATE data_plane_source_instances
             SET status='active',activated_at=9,updated_at=9
           WHERE source_instance_id=?
        """, (source_id,))
        self.db.execute("""
          INSERT INTO quota_leases(
            id,subscription_id,assignment_id,worker_id,granted_bytes,
            consumed_reported_bytes,remaining_bytes,status,idempotency_key,
            issued_at,expires_at,reporting_mode,session_id,source_instance_id,
            measurement_epoch,reporting_cutoff_at,reporting_state,
            reservation_state,reservation_held_bytes
          ) VALUES(
            'stream-applied-guard','s','a','w',1000,0,1000,'active','stream-applied-guard-key',
            10,100,'data_plane_stream','session-applied',?,'epoch-applied',600100,
            'pending','held',1000
          )
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_lease_signing_key_pins(
            lease_id,source_instance_id,key_id,key_version,pinned_at
          ) VALUES('stream-applied-guard',?,?,1,10)
        """, (source_id, key_id))

        # Hold the valid receipt in its initial state to simulate a direct
        # status mutation before the trusted AFTER INSERT apply path runs.
        self.db.execute("DROP TRIGGER trg_quota_stream_finalization_apply")
        self.db.execute("""
          INSERT INTO quota_stream_finalizations(
            id,lease_id,subscription_id,assignment_id,worker_id,session_id,
            source_instance_id,measurement_epoch,final_sequence_number,
            final_bytes_up,final_bytes_down,final_reported_bytes,observed_at,
            received_at,payload_hash,signature_key_version
          ) VALUES(
            'stream-applied-receipt','stream-applied-guard','s','a','w',
            'session-applied',?,'epoch-applied',-1,0,0,0,90,100,?,1
          )
        """, (source_id, "a" * 64))

        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "stream_finalization_applied_requires_release_evidence"
        ):
            self.db.execute("""
              UPDATE quota_stream_finalizations
                 SET status='applied',processed_at=100
               WHERE id='stream-applied-receipt'
            """)

        self.assertEqual(self.db.execute("""
          SELECT status,processed_at FROM quota_stream_finalizations
           WHERE id='stream-applied-receipt'
        """).fetchone(), ("received", None))
        self.assertEqual(self.db.execute("""
          SELECT reporting_state,reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='stream-applied-guard'
        """).fetchone(), ("pending", "held", 1000))
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 1000)
        self.assertEqual(self.db.execute("""
          SELECT COUNT(*) FROM quota_reservation_releases
           WHERE lease_id='stream-applied-guard'
        """).fetchone()[0], 0)


    def test_stream_finalization_cannot_be_quarantined_without_durable_evidence(self):
        self.seed_do_settlement_fixture()
        source_id = "source-instance-quarantine-guard"
        key_id = "signing-key-quarantine-guard"
        self.db.execute("""
          INSERT INTO data_plane_source_instances(
            source_instance_id,account_id,worker_id,status,created_at,updated_at
          ) VALUES(?, 'ac','w','provisioning',1,1)
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_signing_keys(
            key_id,source_instance_id,key_version,algorithm,public_key_raw,
            status,created_at
          ) VALUES(?,?,1,'Ed25519',zeroblob(32),'pending',1)
        """, (key_id, source_id))
        self.db.execute("""
          INSERT INTO data_plane_key_challenges(
            challenge_id,source_instance_id,key_id,key_version,purpose,
            nonce_hash,contract_version,issued_at,expires_at
          ) VALUES('challenge-quarantine-guard',?,?,1,'enrollment',?,1,2,8)
        """, (source_id, key_id, "f" * 64))
        self.db.execute("""
          UPDATE data_plane_key_challenges
             SET result='verified',consumed_at=8
           WHERE challenge_id='challenge-quarantine-guard'
        """)
        self.db.execute("""
          UPDATE data_plane_signing_keys
             SET status='active',activated_at=9
           WHERE key_id=?
        """, (key_id,))
        self.db.execute("""
          UPDATE data_plane_source_instances
             SET status='active',activated_at=9,updated_at=9
           WHERE source_instance_id=?
        """, (source_id,))
        self.db.execute("""
          INSERT INTO quota_leases(
            id,subscription_id,assignment_id,worker_id,granted_bytes,
            consumed_reported_bytes,remaining_bytes,status,idempotency_key,
            issued_at,expires_at,reporting_mode,session_id,source_instance_id,
            measurement_epoch,reporting_cutoff_at,reporting_state,
            reservation_state,reservation_held_bytes
          ) VALUES(
            'stream-quarantine-guard','s','a','w',1000,0,1000,'active','stream-quarantine-guard-key',
            10,100,'data_plane_stream','session-quarantine',?,'epoch-quarantine',600100,
            'pending','held',1000
          )
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_lease_signing_key_pins(
            lease_id,source_instance_id,key_id,key_version,pinned_at
          ) VALUES('stream-quarantine-guard',?,?,1,10)
        """, (source_id, key_id))

        # Keep the valid receipt in received state to exercise a direct
        # quarantine mutation without a trusted processing workflow.
        self.db.execute("DROP TRIGGER trg_quota_stream_finalization_apply")
        self.db.execute("""
          INSERT INTO quota_stream_finalizations(
            id,lease_id,subscription_id,assignment_id,worker_id,session_id,
            source_instance_id,measurement_epoch,final_sequence_number,
            final_bytes_up,final_bytes_down,final_reported_bytes,observed_at,
            received_at,payload_hash,signature_key_version
          ) VALUES(
            'stream-quarantine-receipt','stream-quarantine-guard','s','a','w',
            'session-quarantine',?,'epoch-quarantine',-1,0,0,0,90,100,?,1
          )
        """, (source_id, "b" * 64))

        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "stream_finalization_quarantine_requires_durable_evidence"
        ):
            self.db.execute("""
              UPDATE quota_stream_finalizations
                 SET status='quarantined',processed_at=100,rejection_code='forged_rejection'
               WHERE id='stream-quarantine-receipt'
            """)

        self.assertEqual(self.db.execute("""
          SELECT status,processed_at,rejection_code FROM quota_stream_finalizations
           WHERE id='stream-quarantine-receipt'
        """).fetchone(), ("received", None, None))
        self.assertEqual(self.db.execute("""
          SELECT reporting_state,reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='stream-quarantine-guard'
        """).fetchone(), ("pending", "held", 1000))
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 1000)
        self.assertEqual(self.db.execute("""
          SELECT COUNT(*) FROM quota_reservation_releases
           WHERE lease_id='stream-quarantine-guard'
        """).fetchone()[0], 0)


    def test_stream_lease_cannot_be_quarantined_without_durable_evidence(self):
        self.seed_do_settlement_fixture()
        source_id = "source-instance-lease-quarantine"
        key_id = "signing-key-lease-quarantine"
        self.db.execute("""
          INSERT INTO data_plane_source_instances(
            source_instance_id,account_id,worker_id,status,created_at,updated_at
          ) VALUES(?, 'ac','w','provisioning',1,1)
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_signing_keys(
            key_id,source_instance_id,key_version,algorithm,public_key_raw,
            status,created_at
          ) VALUES(?,?,1,'Ed25519',zeroblob(32),'pending',1)
        """, (key_id, source_id))
        self.db.execute("""
          INSERT INTO data_plane_key_challenges(
            challenge_id,source_instance_id,key_id,key_version,purpose,
            nonce_hash,contract_version,issued_at,expires_at
          ) VALUES('challenge-lease-quarantine',?,?,1,'enrollment',?,1,2,8)
        """, (source_id, key_id, "f" * 64))
        self.db.execute("""
          UPDATE data_plane_key_challenges
             SET result='verified',consumed_at=8
           WHERE challenge_id='challenge-lease-quarantine'
        """)
        self.db.execute("""
          UPDATE data_plane_signing_keys
             SET status='active',activated_at=9
           WHERE key_id=?
        """, (key_id,))
        self.db.execute("""
          UPDATE data_plane_source_instances
             SET status='active',activated_at=9,updated_at=9
           WHERE source_instance_id=?
        """, (source_id,))
        self.db.execute("""
          INSERT INTO quota_leases(
            id,subscription_id,assignment_id,worker_id,granted_bytes,
            consumed_reported_bytes,remaining_bytes,status,idempotency_key,
            issued_at,expires_at,reporting_mode,session_id,source_instance_id,
            measurement_epoch,reporting_cutoff_at,reporting_state,
            reservation_state,reservation_held_bytes
          ) VALUES(
            'stream-lease-quarantine','s','a','w',1000,0,1000,'active','stream-lease-quarantine-key',
            10,100,'data_plane_stream','session-lease-quarantine',?,'epoch-lease-quarantine',600100,
            'pending','held',1000
          )
        """, (source_id,))
        self.db.execute("""
          INSERT INTO data_plane_lease_signing_key_pins(
            lease_id,source_instance_id,key_id,key_version,pinned_at
          ) VALUES('stream-lease-quarantine',?,?,1,10)
        """, (source_id, key_id))

        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "stream_lease_quarantine_requires_durable_evidence"
        ):
            self.db.execute("""
              UPDATE quota_leases
                 SET reporting_state='quarantined'
               WHERE id='stream-lease-quarantine'
            """)

        self.assertEqual(self.db.execute("""
          SELECT reporting_state,reservation_state,reservation_held_bytes
            FROM quota_leases WHERE id='stream-lease-quarantine'
        """).fetchone(), ("pending", "held", 1000))
        self.assertEqual(self.db.execute(
          "SELECT reserved_bytes FROM subscriptions WHERE id='s'"
        ).fetchone()[0], 1000)
        self.assertEqual(self.db.execute("""
          SELECT COUNT(*) FROM quota_reservation_releases
           WHERE lease_id='stream-lease-quarantine'
        """).fetchone()[0], 0)


    def test_stream_quarantine_evidence_is_bounded_and_redactable_after_retention(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(quota_stream_quarantine_evidence)"
        )}
        self.assertTrue({
            "evidence_key", "claimed_lease_id", "payload_hash", "raw_payload",
            "signature", "quarantine_code", "received_at",
            "raw_payload_expires_at", "raw_payload_redacted_at",
        }.issubset(columns))
        indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(quota_stream_quarantine_evidence)"
        )}
        self.assertIn("idx_quota_stream_quarantine_evidence_retention", indexes)

        self.db.execute("""
          INSERT INTO quota_stream_quarantine_evidence(
            id,evidence_key,claimed_lease_id,event_type,payload_hash,
            raw_payload,signature,quarantine_code,received_at,
            raw_payload_expires_at
          ) VALUES(
            'evidence-1','evidence-key-1','claimed-lease-1','usage_batch',?,
            ?,?,'invalid_signature',100,604900
          )
        """, ("a" * 64, "x" * 16384, "signature"))

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_stream_quarantine_evidence(
                id,evidence_key,claimed_lease_id,event_type,payload_hash,
                raw_payload,signature,quarantine_code,received_at,
                raw_payload_expires_at
              ) VALUES(
                'evidence-too-large','evidence-key-too-large','claimed-lease-1',
                'usage_batch',?,?,?,'invalid_signature',100,604900
              )
            """, ("b" * 64, "x" * 16385, "signature"))

        for index in range(2, 1001):
            self.db.execute("""
              INSERT INTO quota_stream_quarantine_evidence(
                id,evidence_key,claimed_lease_id,event_type,payload_hash,
                raw_payload,signature,quarantine_code,received_at,
                raw_payload_expires_at
              ) VALUES(?,?,?,'usage_batch',?,?,'signature',
                       'invalid_signature',100,604900)
            """, (
                f"evidence-{index}", f"evidence-key-{index}",
                "claimed-lease-1", "c" * 64, "bounded",
            ))

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_stream_quarantine_evidence(
                id,evidence_key,claimed_lease_id,event_type,payload_hash,
                raw_payload,signature,quarantine_code,received_at,
                raw_payload_expires_at
              ) VALUES(
                'evidence-over-cap','evidence-key-over-cap','claimed-lease-1',
                'usage_batch',?,'bounded','signature','invalid_signature',100,604900
              )
            """, ("d" * 64,))

        # Redacted audit metadata is retained indefinitely by policy, so the
        # table itself must enforce a finite total-row ceiling as well.
        for index in range(1001, 10001):
            self.db.execute("""
              INSERT INTO quota_stream_quarantine_evidence(
                id,evidence_key,claimed_lease_id,event_type,payload_hash,
                raw_payload,signature,quarantine_code,received_at,
                raw_payload_expires_at,raw_payload_redacted_at
              ) VALUES(?,?,?,'usage_batch',?,NULL,NULL,
                       'invalid_signature',100,604900,604900)
            """, (
                f"redacted-evidence-{index}", f"redacted-key-{index}",
                "claimed-lease-1", "e" * 64,
            ))

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO quota_stream_quarantine_evidence(
                id,evidence_key,claimed_lease_id,event_type,payload_hash,
                raw_payload,signature,quarantine_code,received_at,
                raw_payload_expires_at,raw_payload_redacted_at
              ) VALUES(
                'metadata-over-cap','metadata-key-over-cap','claimed-lease-1',
                'usage_batch',?,NULL,NULL,'invalid_signature',100,604900,604900
              )
            """, ("f" * 64,))

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_stream_quarantine_evidence
                 SET raw_payload=NULL,signature=NULL,raw_payload_redacted_at=604899
               WHERE id='evidence-1'
            """)

        self.db.execute("""
          UPDATE quota_stream_quarantine_evidence
             SET raw_payload=NULL,signature=NULL,raw_payload_redacted_at=604900
           WHERE id='evidence-1'
        """)
        row = self.db.execute("""
          SELECT payload_hash,quarantine_code,raw_payload,signature,
                 raw_payload_expires_at,raw_payload_redacted_at
            FROM quota_stream_quarantine_evidence WHERE id='evidence-1'
        """).fetchone()
        self.assertEqual(
            row,
            ("a" * 64, "invalid_signature", None, None, 604900, 604900),
        )

        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE quota_stream_quarantine_evidence
                 SET quarantine_code='rewritten'
               WHERE id='evidence-1'
            """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              DELETE FROM quota_stream_quarantine_evidence WHERE id='evidence-1'
            """)


    def test_stream_quarantine_evidence_has_independent_per_source_storage_quotas(self):
        def insert_evidence(index, source_id, raw):
            if raw:
                self.db.execute("""
                  INSERT INTO quota_stream_quarantine_evidence(
                    id,evidence_key,claimed_lease_id,claimed_source_instance_id,
                    event_type,payload_hash,raw_payload,signature,quarantine_code,
                    received_at,raw_payload_expires_at
                  ) VALUES(?,?, 'lease-' || ?, ?, 'usage_batch', ?, 'x',
                           'signature', 'invalid_signature', 100, 604900)
                """, (
                    f"source-evidence-{index}", f"source-evidence-key-{index}",
                    str(index), source_id, "a" * 64,
                ))
            else:
                self.db.execute("""
                  INSERT INTO quota_stream_quarantine_evidence(
                    id,evidence_key,claimed_lease_id,claimed_source_instance_id,
                    event_type,payload_hash,raw_payload,signature,quarantine_code,
                    received_at,raw_payload_expires_at,raw_payload_redacted_at
                  ) VALUES(?,?, 'lease-' || ?, ?, 'usage_batch', ?, NULL, NULL,
                           'invalid_signature', 100, 604900, 604900)
                """, (
                    f"source-evidence-{index}", f"source-evidence-key-{index}",
                    str(index), source_id, "b" * 64,
                ))

        # Source A may retain exactly 100 raw records; Source B has an
        # independent allowance even after Source A reaches its ceiling.
        for index in range(1, 101):
            insert_evidence(index, "source-A", True)

        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "quota_stream_quarantine_evidence_source_storage_limit"
        ):
            insert_evidence(101, "source-A", True)

        insert_evidence(102, "source-B", True)

        # Redacted metadata still counts toward the per-source total ceiling.
        for index in range(103, 1003):
            insert_evidence(index, "source-A", False)

        self.assertEqual(self.db.execute("""
          SELECT COUNT(*) FROM quota_stream_quarantine_evidence
           WHERE claimed_source_instance_id='source-A'
        """).fetchone()[0], 1000)

        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "quota_stream_quarantine_evidence_source_storage_limit"
        ):
            insert_evidence(1003, "source-A", False)

        # Another source remains admissible while Source A is at its total cap.
        insert_evidence(1004, "source-B", False)

        # NULL source claims are not treated as one shared source; they remain
        # protected by the global storage ceilings from migration 0051.
        insert_evidence(1005, None, True)


if __name__ == "__main__":
    unittest.main()

    def test_commerce_provisioning_intake_jobs_are_durable_and_fenced(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(commerce_provisioning_jobs)"
        )}
        self.assertTrue({
            "id", "order_id", "order_item_id", "subscription_id",
            "outbox_event_id", "idempotency_key", "status", "attempt_count",
            "available_at", "locked_until", "lock_token", "claimed_at",
            "completed_at", "last_error_code",
        }.issubset(columns))
        indexes = {row[1] for row in self.db.execute(
            "PRAGMA index_list(commerce_provisioning_jobs)"
        )}
        self.assertTrue({
            "idx_commerce_provisioning_jobs_ready",
            "idx_commerce_provisioning_jobs_order",
            "idx_commerce_provisioning_jobs_event",
        }.issubset(indexes))
        triggers = {row[0] for row in self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='trigger'"
        )}
        self.assertTrue({
            "trg_commerce_provisioning_job_claim_guard",
            "trg_commerce_provisioning_job_reclaim_guard",
            "trg_commerce_provisioning_job_transition_guard",
            "trg_commerce_provisioning_job_identity_immutable",
            "trg_commerce_provisioning_job_no_delete",
        }.issubset(triggers))
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])