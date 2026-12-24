#!/usr/bin/env python3
"""Integration tests against the consolidated infrastructure/capacity DDL draft.

Run:
  python docs/sql/test_infrastructure_capacity_schema.py

This executes the complete draft SQL in an in-memory SQLite database. It is
not a Cloudflare D1 deployment or a full VIRAN application-schema test.
"""
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[2]
DDL = ROOT / "docs/sql/infrastructure-capacity-schema.draft.sql"


class InfrastructureCapacitySchemaTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(DDL.read_text(encoding="utf-8"))

        self.db.execute("""
          INSERT INTO subscriptions
            (id,status,quota_bytes,created_at,updated_at)
          VALUES ('s1','active',1000000000,1,1)
        """)
        self.db.execute("""
          INSERT INTO cloudflare_accounts
            (id,label,cloudflare_account_id,status,api_token_ciphertext,
             token_key_version,created_at,updated_at)
          VALUES ('ac1','primary','cf-acct-1','active','ciphertext',1,1,1)
        """)
        self.db.execute("""
          INSERT INTO workers
            (id,account_id,worker_name,status,protocol_capabilities_json,
             created_at,updated_at)
          VALUES ('w1','ac1','worker-one','active','["vless"]',1,1),
                 ('w2','ac1','worker-two','active','["vless"]',1,1)
        """)
        self.db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at,activated_at)
          VALUES ('a1','s1','w1','ac1',1,'active','normal','assign-1',1,1)
        """)
        self.db.execute("""
          INSERT INTO capacity_pools
            (id,worker_id,resource_type,unit,accounting_mode,measurement_kind,
             operational_limit,created_at,updated_at)
          VALUES ('p1','w1','worker_slots','slots','measured','gauge',100,1,1),
                 ('p2','w1','worker_commitments','slots','commitment','gauge',100,1,1),
                 ('p3','w2','other_slots','slots','measured','gauge',100,1,1)
        """)
        self.db.execute("""
          INSERT INTO worker_selection_decisions
            (id,operation_type,subscription_id,selected_worker_id,
             selected_account_id,decision_reason,algorithm_version,
             capacity_policy_version,created_at)
          VALUES ('d1','normal','s1','w1','ac1','best eligible','v1','p1',1)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservations
            (id,operation_type,subscription_id,assignment_id,decision_id,
             idempotency_key,status,created_at,updated_at)
          VALUES ('r1','normal','s1','a1','d1','reserve-1','pending',1,1)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservation_items
            (id,reservation_id,capacity_pool_id,requested_amount,created_at)
          VALUES ('i1','r1','p1',100,1),
                 ('i2','r1','p2',50,1)
        """)
        self._insert_observation("o1", "in1", "p1", "worker_slots")
        self._insert_observation("o2", "in2", "p2", "worker_commitments")
        self.db.execute("""
          UPDATE capacity_reservation_items
             SET release_observation_id='o1' WHERE id='i1'
        """)
        self.db.commit()

    def _insert_observation(self, obs_id, inbox_id, pool_id, metric):
        self.db.execute("""
          INSERT INTO capacity_report_inbox
            (id,source,source_instance_id,idempotency_key,payload_hash,
             payload_json,assignment_id,capacity_pool_id,observed_at,
             received_at,processing_status,processed_at)
          VALUES (?, 'agent','agent-1', ?, 'hash', '{}','a1',?,1,1,'applied',1)
        """, (inbox_id, "idem-"+inbox_id, pool_id))
        self.db.execute("""
          INSERT INTO capacity_observations
            (id,inbox_id,observation_purpose,capacity_pool_id,assignment_id,
             metric_type,metric_value,unit,measurement_kind,measurement_epoch,
             sequence_number,stream_id,source,source_instance_id,registry_version,
             confidence_bps,is_estimated,observed_at,received_at,created_at)
          VALUES (?,?,'capacity_accounting',?,'a1',?,1,'slots',
                  'gauge','epoch-1',1,'stream-1','agent','agent-1','registry-v1',
                  10000,0,1,1,1)
        """, (obs_id, inbox_id, pool_id, metric))

    def tearDown(self):
        self.db.close()

    def event(self, event_id, pool, reservation, item, kind, mode,
              observation=None, reserved=0, consumed=0, committed=0,
              released=0, overage=0, assignment="a1"):
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,reservation_id,reservation_item_id,
            assignment_id,observation_id,event_type,accounting_mode,unit,
            delta_reserved_amount,delta_consumed_amount,
            delta_committed_amount,delta_released_amount,delta_overage_amount,
            idempotency_key,occurred_at,recorded_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, (event_id,pool,reservation,item,assignment,observation,kind,mode,"slots",
              reserved,consumed,committed,released,overage,
              "idem-"+event_id,1,1))
        self.db.commit()

    def one(self, sql, args=()):
        return self.db.execute(sql,args).fetchone()

    def test_measured_lifecycle_and_late_report(self):
        self.event("e1","p1","r1","i1","reserve","measured",reserved=100)
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r1'")
        self.event("e2","p1","r1","i1","consume","measured",
                   observation="o1",reserved=-40,consumed=40)
        self.event("e3","p1","r1","i1","release","measured",
                   observation="o1",reserved=-60,released=60)
        self.db.execute("""
          UPDATE capacity_reservations
             SET status='released',released_at=2 WHERE id='r1'
        """)
        self.db.execute("UPDATE capacity_pools SET operational_limit=42 WHERE id='p1'")
        self.event("e4","p1","r1","i1","late_adjustment","measured",
                   observation="o1",consumed=3,overage=3)

        self.assertEqual(self.one("""
          SELECT reserved_remaining_amount,consumed_amount,released_amount,
                 overage_amount,item_state
          FROM capacity_reservation_items WHERE id='i1'
        """), (0,43,60,3,"released"))
        self.assertEqual(self.one("""
          SELECT reserved_amount,consumed_amount,is_over_capacity
          FROM capacity_pools WHERE id='p1'
        """), (0,43,1))
        self.assertEqual(self.one("""
          SELECT requested_amount =
            reserved_remaining_amount + committed_remaining_amount +
            (consumed_amount-overage_amount) + released_amount
          FROM capacity_reservation_items WHERE id='i1'
        """)[0], 1)

    def test_commitment_reserve_commit_release(self):
        self.event("e1","p2","r1","i2","reserve","commitment",reserved=50)
        self.event("e2","p2","r1","i2","commit","commitment",
                   reserved=-50,committed=50)
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r1'")
        self.event("e3","p2","r1","i2","release","commitment",
                   committed=-50,released=50)
        self.assertEqual(self.one("""
          SELECT reserved_amount,consumed_amount,committed_amount
          FROM capacity_pools WHERE id='p2'
        """), (0,0,0))
        self.assertEqual(self.one("""
          SELECT committed_remaining_amount,released_amount,item_state
          FROM capacity_reservation_items WHERE id='i2'
        """), (0,50,"released"))

    def test_operational_limit_change_recalculates_over_capacity(self):
        self.db.execute(
            "UPDATE capacity_reservation_items SET requested_amount=80 WHERE id='i1'"
        )
        self.event("limit-e1","p1","r1","i1","reserve","measured",reserved=80)
        self.assertEqual(self.one(
            "SELECT is_over_capacity FROM capacity_pools WHERE id='p1'"
        )[0], 0)

        self.db.execute(
            "UPDATE capacity_pools SET operational_limit=50 WHERE id='p1'"
        )
        self.assertEqual(self.one(
            "SELECT is_over_capacity FROM capacity_pools WHERE id='p1'"
        )[0], 1)

        self.db.execute(
            "UPDATE capacity_pools SET operational_limit=100 WHERE id='p1'"
        )
        self.assertEqual(self.one(
            "SELECT is_over_capacity FROM capacity_pools WHERE id='p1'"
        )[0], 0)

    def test_unknown_capacity_blocks_reservation(self):
        self.db.execute("UPDATE capacity_pools SET operational_limit=NULL WHERE id='p1'")
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.event("e1","p1","r1","i1","reserve","measured",reserved=100)
        self.db.rollback()
        self.assertEqual(self.one("SELECT reserved_amount FROM capacity_pools WHERE id='p1'")[0],0)

    def test_insufficient_headroom_blocks_reservation(self):
        self.db.execute("UPDATE capacity_pools SET operational_limit=99 WHERE id='p1'")
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.event("e1","p1","r1","i1","reserve","measured",reserved=100)
        self.db.rollback()

    def test_pool_and_observation_scope_mismatch_rejected(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO capacity_reservation_items
                (id,reservation_id,capacity_pool_id,requested_amount,created_at)
              VALUES ('bad-item','r1','p3',1,1)
            """)
        self.db.rollback()
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r1'")
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.event("bad-event","p1","r1","i1","consume","measured",
                       observation="o2",reserved=-1,consumed=1)
        self.db.rollback()

    def test_exact_reversal_only_accepts_inverse_vector(self):
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,event_type,accounting_mode,unit,
            delta_reserved_amount,idempotency_key,reason_code,occurred_at,recorded_at
          ) VALUES ('recon1','p1','reconciliation_adjustment','measured','slots',
                    5,'recon-idem-1','verified_correction',1,1)
        """)
        self.db.commit()
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,event_type,accounting_mode,unit,
            delta_reserved_amount,idempotency_key,reverses_event_id,
            reason_code,occurred_at,recorded_at
          ) VALUES ('recon2','p1','reconciliation_adjustment','measured','slots',
                    -5,'recon-idem-2','recon1','reverse_verified_correction',2,2)
        """)
        self.db.commit()
        self.assertEqual(self.one("SELECT reserved_amount FROM capacity_pools WHERE id='p1'")[0],0)

    def test_non_inverse_reversal_is_rejected(self):
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,event_type,accounting_mode,unit,
            delta_reserved_amount,idempotency_key,reason_code,occurred_at,recorded_at
          ) VALUES ('recon1','p1','reconciliation_adjustment','measured','slots',
                    5,'recon-idem-1','verified_correction',1,1)
        """)
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO capacity_accounting_events (
                id,capacity_pool_id,event_type,accounting_mode,unit,
                delta_reserved_amount,idempotency_key,reverses_event_id,
                reason_code,occurred_at,recorded_at
              ) VALUES ('recon2','p1','reconciliation_adjustment','measured','slots',
                        -4,'recon-idem-2','recon1','bad_partial_reverse',2,2)
            """)
        self.db.rollback()

    def test_projection_safe_integer_overflow_is_rejected(self):
        self.db.execute("""
          UPDATE capacity_pools
             SET consumed_amount=9007199254740991 WHERE id='p1'
        """)
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO capacity_accounting_events (
                id,capacity_pool_id,event_type,accounting_mode,unit,
                delta_consumed_amount,idempotency_key,reason_code,occurred_at,recorded_at
              ) VALUES ('overflow1','p1','reconciliation_adjustment','measured','slots',
                        1,'overflow-idem','overflow_test',1,1)
            """)
        self.db.rollback()

    def test_reservation_terminal_state_cannot_reopen(self):
        self.db.execute("""
          UPDATE capacity_reservations
             SET status='failed',released_at=2 WHERE id='r1'
        """)
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE capacity_reservations
                 SET status='pending',released_at=NULL WHERE id='r1'
            """)
        self.db.rollback()

    def test_pool_contract_is_immutable(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE capacity_pools SET accounting_mode='commitment' WHERE id='p1'")
        self.db.rollback()

    def test_failed_assignment_cannot_reserve_capacity(self):
        self.db.execute("""
          UPDATE worker_assignments
             SET status='failed',ended_at=2 WHERE id='a1'
        """)
        self.db.commit()
        with self.assertRaisesRegex(
            sqlite3.IntegrityError,
            "capacity_pool_unknown_or_insufficient_headroom"
        ):
            self.event("failed-assignment-reserve","p1","r1","i1",
                       "reserve","measured",reserved=100)
        self.db.rollback()
        self.assertEqual(self.one(
            "SELECT reserved_amount FROM capacity_pools WHERE id='p1'"
        )[0], 0)
        self.assertEqual(self.one(
            "SELECT COUNT(*) FROM capacity_accounting_events"
        )[0], 0)

    def test_terminal_assignment_releases_capacity_and_allows_failover(self):
        self.event("failover-reserve-measured","p1","r1","i1",
                   "reserve","measured",reserved=100)
        self.event("failover-reserve-commitment","p2","r1","i2",
                   "reserve","commitment",reserved=50)
        self.event("failover-commit-commitment","p2","r1","i2",
                   "commit","commitment",reserved=-50,committed=50)
        self.db.execute("""
          UPDATE capacity_reservations SET status='committed' WHERE id='r1'
        """)
        self.db.execute("""
          UPDATE workers
             SET status='unhealthy',updated_at=10 WHERE id='w1'
        """)
        self.db.commit()

        self.assertEqual(self.one("""
          SELECT status,released_at FROM capacity_reservations WHERE id='r1'
        """), ("released",10))
        self.assertEqual(self.one("""
          SELECT reserved_amount,committed_amount
            FROM capacity_pools WHERE id='p1'
        """), (0,0))
        self.assertEqual(self.one("""
          SELECT reserved_amount,committed_amount
            FROM capacity_pools WHERE id='p2'
        """), (0,0))
        self.assertEqual(self.one("""
          SELECT released_amount,item_state FROM capacity_reservation_items
           WHERE id='i1'
        """), (100,"released"))
        self.assertEqual(self.one("""
          SELECT released_amount,item_state FROM capacity_reservation_items
           WHERE id='i2'
        """), (50,"released"))
        self.assertEqual(self.one("""
          SELECT COUNT(*) FROM capacity_accounting_events
           WHERE event_type='release'
             AND id LIKE 'assignment-terminal-release-a1-%'
        """)[0], 2)

        self.db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at,activated_at)
          VALUES ('a2','s1','w2','ac1',2,'active','failover',
                  'assign-failover-2',11,11)
        """)
        self.db.execute("""
          INSERT INTO worker_selection_decisions
            (id,operation_type,subscription_id,selected_worker_id,
             selected_account_id,decision_reason,algorithm_version,
             capacity_policy_version,created_at)
          VALUES ('d2','failover','s1','w2','ac1','replacement after failure',
                  'v1','p1',11)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservations
            (id,operation_type,subscription_id,assignment_id,decision_id,
             idempotency_key,status,created_at,updated_at)
          VALUES ('r2','failover','s1','a2','d2','reserve-failover-2',
                  'pending',11,11)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservation_items
            (id,reservation_id,capacity_pool_id,requested_amount,created_at)
          VALUES ('i3','r2','p3',25,11)
        """)
        self.event("failover-new-worker-reserve","p3","r2","i3",
                   "reserve","measured",reserved=25,assignment="a2")
        self.assertEqual(self.one("""
          SELECT reserved_amount FROM capacity_pools WHERE id='p3'
        """)[0], 25)
        self.assertEqual(self.one("""
          SELECT status FROM worker_assignments WHERE id='a2'
        """)[0], "active")


    def test_atomic_failover_reserves_before_switch_and_activates_once(self):
        # Prepare replacement, reserve capacity, commit reservation, fail old
        # worker (releasing its reservation), then activate replacement in one tx.
        self.event("atomic-old-reserve","p1","r1","i1",
                   "reserve","measured",reserved=100)
        self.db.execute("""
          UPDATE capacity_reservations SET status='committed' WHERE id='r1'
        """)
        self.db.commit()

        self.db.execute("BEGIN IMMEDIATE")
        self.db.execute("""
          INSERT INTO worker_selection_decisions
            (id,operation_type,subscription_id,selected_worker_id,
             selected_account_id,decision_reason,algorithm_version,
             capacity_policy_version,created_at)
          VALUES ('atomic-d2','failover','s1','w2','ac1',
                  'healthy replacement with capacity','selector-v1','capacity-v1',20)
        """)
        self.db.execute("""
          INSERT INTO worker_selection_candidates
            (id,decision_id,worker_id,eligibility_status,ranking_score,
             ranking_details_json,candidate_rank,created_at)
          VALUES ('atomic-c2','atomic-d2','w2','eligible',900,
                  '{"health":"active","headroom":75}',1,20)
        """)
        self.db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at,created_by_decision_id)
          VALUES ('atomic-a2','s1','w2','ac1',2,'provisioning','failover',
                  'atomic-assign-2',20,'atomic-d2')
        """)
        self.db.execute("""
          INSERT INTO capacity_reservations
            (id,operation_type,subscription_id,assignment_id,decision_id,
             idempotency_key,status,created_at,updated_at)
          VALUES ('atomic-r2','failover','s1','atomic-a2','atomic-d2',
                  'atomic-reserve-2','pending',20,20)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservation_items
            (id,reservation_id,capacity_pool_id,requested_amount,created_at)
          VALUES ('atomic-i2','atomic-r2','p3',25,20)
        """)
        self.event("atomic-new-reserve","p3","atomic-r2","atomic-i2",
                   "reserve","measured",reserved=25,assignment="atomic-a2")
        self.db.execute("""
          UPDATE capacity_reservations
             SET status='committed',updated_at=21 WHERE id='atomic-r2'
        """)
        self.db.execute("""
          UPDATE workers SET status='unhealthy',updated_at=21 WHERE id='w1'
        """)
        self.db.execute("""
          UPDATE worker_assignments
             SET status='active',activated_at=21 WHERE id='atomic-a2'
        """)
        self.db.commit()

        self.assertEqual(self.one("""
          SELECT status FROM worker_assignments WHERE id='a1'
        """)[0], "failed")
        self.assertEqual(self.one("""
          SELECT status FROM worker_assignments WHERE id='atomic-a2'
        """)[0], "active")
        self.assertEqual(self.one("""
          SELECT COUNT(*) FROM worker_assignments
           WHERE subscription_id='s1' AND status='active'
        """)[0], 1)
        self.assertEqual(self.one("""
          SELECT status FROM capacity_reservations WHERE id='r1'
        """)[0], "released")
        self.assertEqual(self.one("""
          SELECT status FROM capacity_reservations WHERE id='atomic-r2'
        """)[0], "committed")
        self.assertEqual(self.one("""
          SELECT reserved_amount FROM capacity_pools WHERE id='p1'
        """)[0], 0)
        self.assertEqual(self.one("""
          SELECT reserved_amount FROM capacity_pools WHERE id='p3'
        """)[0], 25)

    def test_atomic_failover_rolls_back_when_replacement_capacity_is_unknown(self):
        # A failed reserve aborts the whole switch: the old worker and assignment
        # remain active and no partial replacement rows survive.
        self.db.execute("UPDATE capacity_pools SET operational_limit=NULL WHERE id='p3'")
        self.db.commit()
        self.db.execute("BEGIN IMMEDIATE")
        try:
            self.db.execute("""
              INSERT INTO worker_selection_decisions
                (id,operation_type,subscription_id,selected_worker_id,
                 selected_account_id,decision_reason,algorithm_version,
                 capacity_policy_version,created_at)
              VALUES ('rollback-d2','failover','s1','w2','ac1',
                      'unknown replacement capacity','selector-v1','capacity-v1',30)
            """)
            self.db.execute("""
              INSERT INTO worker_assignments
                (id,subscription_id,worker_id,account_id,generation,status,
                 operation_type,idempotency_key,created_at,created_by_decision_id)
              VALUES ('rollback-a2','s1','w2','ac1',2,'provisioning','failover',
                      'rollback-assign-2',30,'rollback-d2')
            """)
            self.db.execute("""
              INSERT INTO capacity_reservations
                (id,operation_type,subscription_id,assignment_id,decision_id,
                 idempotency_key,status,created_at,updated_at)
              VALUES ('rollback-r2','failover','s1','rollback-a2','rollback-d2',
                      'rollback-reserve-2','pending',30,30)
            """)
            self.db.execute("""
              INSERT INTO capacity_reservation_items
                (id,reservation_id,capacity_pool_id,requested_amount,created_at)
              VALUES ('rollback-i2','rollback-r2','p3',25,30)
            """)
            with self.assertRaisesRegex(sqlite3.IntegrityError,
                                        "capacity_pool_unknown_or_insufficient_headroom"):
                self.event("rollback-new-reserve","p3","rollback-r2","rollback-i2",
                           "reserve","measured",reserved=25,assignment="rollback-a2")
            self.db.rollback()
        except Exception:
            self.db.rollback()
            raise

        self.assertEqual(self.one("""
          SELECT status FROM worker_assignments WHERE id='a1'
        """)[0], "active")
        self.assertEqual(self.one("""
          SELECT status FROM workers WHERE id='w1'
        """)[0], "active")
        self.assertEqual(self.one("""
          SELECT COUNT(*) FROM worker_assignments WHERE id='rollback-a2'
        """)[0], 0)
        self.assertEqual(self.one("""
          SELECT reserved_amount FROM capacity_pools WHERE id='p1'
        """)[0], 0)


    def test_failover_activation_rejects_unaccounted_reservation_item(self):
        self.db.execute("""
          INSERT INTO worker_selection_decisions
            (id,operation_type,subscription_id,selected_worker_id,
             selected_account_id,decision_reason,algorithm_version,
             capacity_policy_version,created_at)
          VALUES ('unaccounted-d2','failover','s1','w2','ac1',
                  'must have accounted capacity','selector-v1','capacity-v1',40)
        """)
        self.db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at,created_by_decision_id)
          VALUES ('unaccounted-a2','s1','w2','ac1',2,'provisioning','failover',
                  'unaccounted-assign-2',40,'unaccounted-d2')
        """)
        self.db.execute("""
          INSERT INTO capacity_reservations
            (id,operation_type,subscription_id,assignment_id,decision_id,
             idempotency_key,status,created_at,updated_at)
          VALUES ('unaccounted-r2','failover','s1','unaccounted-a2','unaccounted-d2',
                  'unaccounted-reserve-2','committed',40,40)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservation_items
            (id,reservation_id,capacity_pool_id,requested_amount,created_at)
          VALUES ('unaccounted-i2','unaccounted-r2','p3',25,40)
        """)
        with self.assertRaisesRegex(sqlite3.IntegrityError,
                                    "failover_activation_requires_healthy_worker_and_committed_capacity"):
            self.db.execute("""
              UPDATE worker_assignments SET status='active',activated_at=41
               WHERE id='unaccounted-a2'
            """)
        self.assertEqual(self.one("""
          SELECT status FROM worker_assignments WHERE id='unaccounted-a2'
        """)[0], "provisioning")

    def test_unhealthy_worker_cannot_reserve_capacity(self):
        self.db.execute("""
          UPDATE workers SET status='degraded' WHERE id='w2'
        """)
        self.db.execute("""
          INSERT INTO worker_assignments
            (id,subscription_id,worker_id,account_id,generation,status,
             operation_type,idempotency_key,created_at)
          VALUES ('degraded-a2','s1','w2','ac1',2,'provisioning','normal',
                  'degraded-assign-2',42)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservations
            (id,operation_type,subscription_id,assignment_id,idempotency_key,
             status,created_at,updated_at)
          VALUES ('degraded-r2','normal','s1','degraded-a2','degraded-reserve-2',
                  'pending',42,42)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservation_items
            (id,reservation_id,capacity_pool_id,requested_amount,created_at)
          VALUES ('degraded-i2','degraded-r2','p3',25,42)
        """)
        with self.assertRaisesRegex(sqlite3.IntegrityError,
                                    "capacity_pool_unknown_or_insufficient_headroom"):
            self.event("degraded-reserve-event","p3","degraded-r2","degraded-i2",
                       "reserve","measured",reserved=25,assignment="degraded-a2")

    def test_assignment_terminal_state_cannot_reactivate(self):
        self.db.execute("""
          UPDATE worker_assignments SET status='ended',ended_at=2 WHERE id='a1'
        """)
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE worker_assignments SET status='active',ended_at=NULL WHERE id='a1'
            """)
        self.db.rollback()

    def test_one_active_assignment_per_subscription(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO worker_assignments
                (id,subscription_id,worker_id,account_id,generation,status,
                 operation_type,idempotency_key,created_at,activated_at)
              VALUES ('a2','s1','w2','ac1',2,'active','failover','assign-2',2,2)
            """)
        self.db.rollback()

    def test_event_history_immutable(self):
        self.event("e1","p1","r1","i1","reserve","measured",reserved=100)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              UPDATE capacity_accounting_events
                 SET delta_reserved_amount=99 WHERE id='e1'
            """)
        self.db.rollback()

    def test_failed_batch_rolls_back_event_and_projection(self):
        self.db.execute("BEGIN")
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,reservation_id,reservation_item_id,
            assignment_id,event_type,accounting_mode,unit,
            delta_reserved_amount,idempotency_key,occurred_at,recorded_at
          ) VALUES ('e1','p1','r1','i1','a1','reserve','measured','slots',
                    100,'idem-e1',1,1)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO capacity_accounting_events (
                id,capacity_pool_id,reservation_id,reservation_item_id,
                assignment_id,event_type,accounting_mode,unit,
                delta_reserved_amount,idempotency_key,occurred_at,recorded_at
              ) VALUES ('e2','p1','r1','i1','a1','reserve','measured','slots',
                        100,'idem-e2',1,1)
            """)
        self.db.rollback()
        self.assertEqual(self.one("SELECT COUNT(*) FROM capacity_accounting_events")[0],0)
        self.assertEqual(self.one("SELECT reserved_amount FROM capacity_pools WHERE id='p1'")[0],0)


    def test_competing_reservations_are_serialized_without_overallocation(self):
        # Use a file-backed database: separate SQLite connections cannot share
        # an in-memory database, and BEGIN IMMEDIATE exercises writer locking.
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "capacity-race.sqlite"
            seed = sqlite3.connect(db_path)
            self.db.backup(seed)
            seed.close()

            first = sqlite3.connect(db_path, timeout=10)
            first.execute("PRAGMA foreign_keys = ON")
            first.execute("""
              UPDATE capacity_reservation_items
                 SET requested_amount=60 WHERE id='i1'
            """)
            first.execute("""
              INSERT INTO subscriptions
                (id,status,quota_bytes,created_at,updated_at)
              VALUES ('s2','active',1000000000,1,1)
            """)
            first.execute("""
              INSERT INTO worker_assignments
                (id,subscription_id,worker_id,account_id,generation,status,
                 operation_type,idempotency_key,created_at,activated_at)
              VALUES ('a2','s2','w1','ac1',1,'provisioning','normal','assign-2',2,2)
            """)
            first.execute("""
              INSERT INTO capacity_reservations
                (id,operation_type,subscription_id,assignment_id,idempotency_key,
                 status,created_at,updated_at)
              VALUES ('r2','normal','s2','a2','reserve-2','pending',2,2)
            """)
            first.execute("""
              INSERT INTO capacity_reservation_items
                (id,reservation_id,capacity_pool_id,requested_amount,created_at)
              VALUES ('i3','r2','p1',60,2)
            """)
            first.commit()

            second_started = threading.Event()
            second_result = {}

            def competing_writer():
                second = sqlite3.connect(db_path, timeout=10)
                second.execute("PRAGMA foreign_keys = ON")
                try:
                    second_started.set()
                    second.execute("BEGIN IMMEDIATE")
                    second.execute("""
                      INSERT INTO capacity_accounting_events (
                        id,capacity_pool_id,reservation_id,reservation_item_id,
                        assignment_id,event_type,accounting_mode,unit,
                        delta_reserved_amount,idempotency_key,occurred_at,recorded_at
                      ) VALUES ('race-e2','p1','r2','i3','a2','reserve',
                                'measured','slots',60,'race-idem-2',3,3)
                    """)
                    second.commit()
                    second_result["outcome"] = "committed"
                except sqlite3.IntegrityError as exc:
                    second.rollback()
                    second_result["outcome"] = "rejected"
                    second_result["error"] = str(exc)
                finally:
                    second.close()

            # First writer obtains SQLite's reserved write lock and records 60.
            first.execute("BEGIN IMMEDIATE")
            first.execute("""
              INSERT INTO capacity_accounting_events (
                id,capacity_pool_id,reservation_id,reservation_item_id,
                assignment_id,event_type,accounting_mode,unit,
                delta_reserved_amount,idempotency_key,occurred_at,recorded_at
              ) VALUES ('race-e1','p1','r1','i1','a1','reserve',
                        'measured','slots',60,'race-idem-1',2,2)
            """)

            thread = threading.Thread(target=competing_writer)
            thread.start()
            self.assertTrue(second_started.wait(timeout=2))
            # Releasing the first transaction lets the second writer continue.
            first.commit()
            thread.join(timeout=12)
            first.close()

            self.assertFalse(thread.is_alive(), "second writer did not finish")
            self.assertEqual(second_result.get("outcome"), "rejected")
            self.assertIn("capacity_pool_unknown_or_insufficient_headroom",
                          second_result.get("error", ""))

            verify = sqlite3.connect(db_path)
            self.assertEqual(verify.execute(
                "SELECT reserved_amount FROM capacity_pools WHERE id='p1'"
            ).fetchone()[0], 60)
            self.assertEqual(verify.execute(
                "SELECT COUNT(*) FROM capacity_accounting_events "
                "WHERE event_type='reserve' AND capacity_pool_id='p1'"
            ).fetchone()[0], 1)
            verify.close()



if __name__ == "__main__":
    unittest.main(verbosity=2)
