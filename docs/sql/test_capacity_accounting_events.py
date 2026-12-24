#!/usr/bin/env python3
"""Local SQLite integration tests for capacity-accounting-events.draft.sql.

Run from repository root:
  python3 docs/sql/test_capacity_accounting_events.py

Uses only Python's standard library. This is a focused fixture, not the complete
VIRAN schema and not a Cloudflare D1 compatibility certification.
"""
from pathlib import Path
import sqlite3
import unittest

ROOT = Path(__file__).resolve().parents[2]
DDL_PATH = ROOT / "docs/sql/capacity-accounting-events.draft.sql"

FIXTURE_SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE capacity_pools (
  id TEXT PRIMARY KEY,
  accounting_mode TEXT NOT NULL CHECK(accounting_mode IN ('measured','commitment')),
  unit TEXT NOT NULL,
  operational_limit INTEGER,
  reserved_amount INTEGER NOT NULL DEFAULT 0 CHECK(reserved_amount >= 0),
  consumed_amount INTEGER NOT NULL DEFAULT 0 CHECK(consumed_amount >= 0),
  committed_amount INTEGER NOT NULL DEFAULT 0 CHECK(committed_amount >= 0),
  version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  is_over_capacity INTEGER NOT NULL DEFAULT 0 CHECK(is_over_capacity IN (0,1)),
  CHECK(accounting_mode != 'measured' OR committed_amount = 0),
  CHECK(accounting_mode != 'commitment' OR consumed_amount = 0)
) STRICT;

CREATE TABLE worker_assignments (
  id TEXT PRIMARY KEY
) STRICT;

CREATE TABLE capacity_reservations (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES worker_assignments(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('pending','committed','released','expired','failed'))
) STRICT;

CREATE TABLE capacity_reservation_items (
  id TEXT PRIMARY KEY,
  reservation_id TEXT NOT NULL REFERENCES capacity_reservations(id) ON DELETE RESTRICT,
  capacity_pool_id TEXT NOT NULL REFERENCES capacity_pools(id) ON DELETE RESTRICT,
  requested_amount INTEGER NOT NULL CHECK(requested_amount > 0),
  reserved_remaining_amount INTEGER NOT NULL DEFAULT 0,
  committed_remaining_amount INTEGER NOT NULL DEFAULT 0,
  consumed_amount INTEGER NOT NULL DEFAULT 0,
  released_amount INTEGER NOT NULL DEFAULT 0,
  overage_amount INTEGER NOT NULL DEFAULT 0,
  item_state TEXT NOT NULL DEFAULT 'pending'
    CHECK(item_state IN ('pending','reserved','committed','awaiting_measurement','released')),
  transition_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE capacity_observations (
  id TEXT PRIMARY KEY,
  capacity_pool_id TEXT NOT NULL REFERENCES capacity_pools(id) ON DELETE RESTRICT,
  assignment_id TEXT NOT NULL REFERENCES worker_assignments(id) ON DELETE RESTRICT,
  observation_purpose TEXT NOT NULL CHECK(observation_purpose IN ('capacity_accounting','telemetry'))
) STRICT;
"""

class CapacityAccountingTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(FIXTURE_SCHEMA)
        self.db.executescript(DDL_PATH.read_text(encoding="utf-8"))
        self.db.execute("INSERT INTO worker_assignments(id) VALUES ('a1')")
        self.db.execute("""
          INSERT INTO capacity_pools
            (id,accounting_mode,unit,operational_limit)
          VALUES ('p1','measured','slots',42),
                 ('p2','commitment','slots',100)
        """)
        self.db.execute("""
          INSERT INTO capacity_reservations(id,assignment_id,status)
          VALUES ('r1','a1','pending'),('r2','a1','pending')
        """)
        self.db.execute("""
          INSERT INTO capacity_reservation_items
            (id,reservation_id,capacity_pool_id,requested_amount)
          VALUES ('i1','r1','p1',100),('i2','r2','p2',50)
        """)
        self.db.execute("""
          INSERT INTO capacity_observations(id,capacity_pool_id,assignment_id,observation_purpose)
          VALUES ('o1','p1','a1','capacity_accounting'),
                 ('o2','p2','a1','capacity_accounting')
        """)
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def event(self, *, id, pool, reservation, item, assignment="a1",
              observation=None, kind, mode, unit="slots", reserved=0,
              consumed=0, committed=0, released=0, overage=0):
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,reservation_id,reservation_item_id,
            assignment_id,observation_id,event_type,accounting_mode,unit,
            delta_reserved_amount,delta_consumed_amount,
            delta_committed_amount,delta_released_amount,delta_overage_amount,
            idempotency_key,occurred_at,recorded_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, (id,pool,reservation,item,assignment,observation,kind,mode,unit,
              reserved,consumed,committed,released,overage,
              "idem-"+id,1,1))
        self.db.commit()

    def scalar(self, sql, args=()):
        return self.db.execute(sql,args).fetchone()[0]

    def test_measured_reserve_consume_release_late_report(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r1'")
        self.event(id="e2",pool="p1",reservation="r1",item="i1",
                   observation="o1",kind="consume",mode="measured",
                   reserved=-40,consumed=40)
        self.event(id="e3",pool="p1",reservation="r1",item="i1",
                   kind="release",mode="measured",reserved=-60,released=60)
        self.db.execute("UPDATE capacity_reservations SET status='released' WHERE id='r1'")
        self.event(id="e4",pool="p1",reservation="r1",item="i1",
                   observation="o1",kind="late_adjustment",mode="measured",
                   consumed=3,overage=3)

        item = self.db.execute("""
          SELECT reserved_remaining_amount,consumed_amount,released_amount,
                 overage_amount,item_state
          FROM capacity_reservation_items WHERE id='i1'
        """).fetchone()
        self.assertEqual(item,(0,43,60,3,"released"))
        pool = self.db.execute("""
          SELECT reserved_amount,consumed_amount,committed_amount,is_over_capacity
          FROM capacity_pools WHERE id='p1'
        """).fetchone()
        self.assertEqual(pool,(0,43,0,1))
        self.assertEqual(
          self.scalar("""SELECT requested_amount =
            reserved_remaining_amount + committed_remaining_amount +
            (consumed_amount-overage_amount) + released_amount
            FROM capacity_reservation_items WHERE id='i1'"""),1)

    def test_duplicate_idempotency_key_rejected(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO capacity_accounting_events (
                id,capacity_pool_id,reservation_id,reservation_item_id,
                assignment_id,event_type,accounting_mode,unit,
                delta_reserved_amount,idempotency_key,occurred_at,recorded_at
              ) VALUES ('e2','p1','r1','i1','a1','reserve','measured','slots',
                        100,'idem-e1',1,1)
            """)
        self.db.rollback()

    def test_over_release_rejected(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        with self.assertRaises(sqlite3.IntegrityError):
            self.event(id="e2",pool="p1",reservation="r1",item="i1",
                       kind="release",mode="measured",reserved=-101,released=101)
        self.db.rollback()
        self.assertEqual(self.scalar("SELECT reserved_amount FROM capacity_pools WHERE id='p1'"),100)

    def test_wrong_pool_observation_rejected(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r1'")
        with self.assertRaises(sqlite3.IntegrityError):
            self.event(id="e2",pool="p1",reservation="r1",item="i1",
                       observation="o2",kind="consume",mode="measured",
                       reserved=-1,consumed=1)
        self.db.rollback()

    def test_commitment_mode_uses_committed_not_consumed(self):
        self.event(id="e5",pool="p2",reservation="r2",item="i2",
                   kind="reserve",mode="commitment",reserved=50)
        self.event(id="e6",pool="p2",reservation="r2",item="i2",
                   kind="commit",mode="commitment",reserved=-50,committed=50)
        self.assertEqual(
          self.db.execute("SELECT reserved_amount,consumed_amount,committed_amount FROM capacity_pools WHERE id='p2'").fetchone(),
          (0,0,50))
        self.assertEqual(
          self.db.execute("SELECT item_state,committed_remaining_amount FROM capacity_reservation_items WHERE id='i2'").fetchone(),
          ("committed",50))

    def test_event_history_is_immutable(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("UPDATE capacity_accounting_events SET delta_reserved_amount=99 WHERE id='e1'")
        self.db.rollback()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("DELETE FROM capacity_accounting_events WHERE id='e1'")
        self.db.rollback()

    def test_batch_failure_rolls_back_prior_event(self):
        self.db.execute("BEGIN")
        self.db.execute("""
          INSERT INTO capacity_accounting_events (
            id,capacity_pool_id,reservation_id,reservation_item_id,
            assignment_id,event_type,accounting_mode,unit,
            delta_reserved_amount,idempotency_key,occurred_at,recorded_at
          ) VALUES ('batch1','p1','r1','i1','a1','reserve','measured','slots',
                    100,'batch-idem-1',1,1)
        """)
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute("""
              INSERT INTO capacity_accounting_events (
                id,capacity_pool_id,reservation_id,reservation_item_id,
                assignment_id,event_type,accounting_mode,unit,
                delta_reserved_amount,idempotency_key,occurred_at,recorded_at
              ) VALUES ('batch2','p1','r1','i1','a1','reserve','measured','slots',
                        100,'batch-idem-2',1,1)
            """)
        self.db.rollback()
        self.assertEqual(self.scalar("SELECT COUNT(*) FROM capacity_accounting_events"),0)
        self.assertEqual(self.scalar("SELECT reserved_amount FROM capacity_pools WHERE id='p1'"),0)

    def test_commitment_release_frees_committed_capacity(self):
        self.event(id="e5",pool="p2",reservation="r2",item="i2",
                   kind="reserve",mode="commitment",reserved=50)
        self.event(id="e6",pool="p2",reservation="r2",item="i2",
                   kind="commit",mode="commitment",reserved=-50,committed=50)
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r2'")
        self.event(id="e7",pool="p2",reservation="r2",item="i2",
                   kind="release",mode="commitment",committed=-50,released=50)
        self.assertEqual(
          self.db.execute("SELECT reserved_amount,committed_amount FROM capacity_pools WHERE id='p2'").fetchone(),
          (0,0))
        self.assertEqual(
          self.db.execute("SELECT committed_remaining_amount,released_amount,item_state FROM capacity_reservation_items WHERE id='i2'").fetchone(),
          (0,50,"released"))

    def test_late_adjustment_rejected_before_item_is_terminal(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        self.db.execute("UPDATE capacity_reservations SET status='committed' WHERE id='r1'")
        self.event(id="e2",pool="p1",reservation="r1",item="i1",
                   observation="o1",kind="consume",mode="measured",
                   reserved=-10,consumed=10)
        with self.assertRaises(sqlite3.IntegrityError):
            self.event(id="e3",pool="p1",reservation="r1",item="i1",
                       observation="o1",kind="late_adjustment",mode="measured",
                       consumed=1,overage=1)
        self.db.rollback()

    def test_reservation_assignment_scope_mismatch_rejected(self):
        self.db.execute("INSERT INTO worker_assignments(id) VALUES ('a2')")
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.event(id="e1",pool="p1",reservation="r1",item="i1",
                       assignment="a2",kind="reserve",mode="measured",reserved=100)
        self.db.rollback()

    def test_measured_pool_rejects_commitment_mode_event(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.event(id="e1",pool="p1",reservation="r1",item="i1",
                       kind="reserve",mode="commitment",reserved=100)
        self.db.rollback()

    def test_late_adjustment_without_observation_rejected(self):
        self.event(id="e1",pool="p1",reservation="r1",item="i1",
                   kind="reserve",mode="measured",reserved=100)
        self.event(id="e2",pool="p1",reservation="r1",item="i1",
                   kind="release",mode="measured",reserved=-100,released=100)
        self.db.execute("UPDATE capacity_reservations SET status='released' WHERE id='r1'")
        self.db.commit()
        with self.assertRaises(sqlite3.IntegrityError):
            self.event(id="e3",pool="p1",reservation="r1",item="i1",
                       kind="late_adjustment",mode="measured",
                       consumed=2,overage=2)
        self.db.rollback()

if __name__ == "__main__":
    unittest.main(verbosity=2)
