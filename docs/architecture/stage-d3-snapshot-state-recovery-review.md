# Stage D3 — Durable Snapshot State and Recovery Concurrency Review

## Status

Focused design review addendum for PR88 and PR89. Documentation only. It does not authorize SQL, migrations, runtime integration, numeric Grant policy values, Cloudflare resources, deployment, or PR merge.

## Findings

PR88 defines immutable snapshot data and a lifecycle state machine. PR89 closes the policy activation race at snapshot insertion. Before implementing the D1 store, the design still needs an executable contract for concurrent recovery workers and for ambiguous D1 state-transition results.

A unique request ID prevents two different snapshots for one attempt, but it does not by itself prevent two isolates from reading the same `prepared` or `admission_in_progress` snapshot and concurrently driving the same admission saga. Likewise, a conditional state update can return zero rows or have an ambiguous client outcome; callers must not infer the transition result without readback.

## 1. Guard every mutable state transition

Every snapshot state transition must be a compare-and-swap write that includes:

- exact `snapshot_id` and `request_id`;
- exact immutable `snapshot_hash` and `schema_version`;
- expected current state;
- allowed target state and any required identity/fencing predicates.

The write must report whether exactly one row changed. Zero rows is not success. It means either the expected state no longer holds or the row/identity does not match; the caller must read the row and verify the full immutable snapshot before deciding what happened.

If the D1 request outcome is unknown (timeout, transport failure, isolate interruption), do not repeat with a new state assumption. Read back by stable request ID, verify the canonical payload and hash, then classify:

- exact target state: transition committed;
- exact expected state: transition did not commit and may be retried with the same predicate;
- any other state or immutable-field mismatch: conflict/uncertain; do not invoke a new side effect.

State timestamps are audit metadata only. They must not be used as evidence that a Durable Object command was or was not applied.

## 2. Concurrent recovery workers

Two isolates may recover the same persisted snapshot after a timeout, retry, or deployment restart. The implementation must choose and test one of these safe approaches:

### Preferred initial approach: replay-safe deterministic commands

- Derive each Coordinator and Quota Ledger command ID deterministically from the immutable snapshot identity, operation name, and a versioned command-ID derivation scheme.
- Every DO command must be idempotent for the complete command payload. Reusing the same command ID with a different payload must be rejected as an idempotency conflict.
- Both isolates must use only the persisted snapshot values; neither may recalculate policy, timestamps, lease, fencing token, Grant ID, or identity.
- Read back each DO after command outcomes, including unknown outcomes. Do not mark the snapshot admitted until both authoritative DO states match the exact snapshot and the Coordinator is active.
- Concurrent identical replays may race, but must converge to one logical Coordinator reservation, one Quota Session, and one Grant. No second reservation or Grant may be created.

This approach is acceptable only if the existing Coordinator and Quota Ledger implementations demonstrably provide those exact idempotency guarantees for every command in the admission sequence. If any command is not replay-safe, admission integration remains blocked until a fenced execution-ownership protocol is designed and tested. A D1-only lease is not sufficient: an expired lease cannot stop a stale isolate from issuing a Durable Object command unless the DO also validates a newer fencing generation.

### Required concurrency tests

1. Two isolates process the same `prepared` snapshot simultaneously; exactly one logical Coordinator reservation, Session, and Grant result.
2. Two isolates resume the same `admission_in_progress` snapshot after one command response is lost; both use identical command IDs and payloads and converge by readback.
3. Same command ID with a changed payload is rejected without mutation.
4. One isolate attempts a state transition after another has advanced the snapshot; compare-and-swap returns zero and the stale isolate does not issue a later command based on stale state.
5. Two isolates both observe all DO states ready and attempt `admitted`; one CAS wins, the other reads back the same admitted snapshot and returns the same logical result.
6. A state-transition D1 request commits but its response is lost; recovery reads back the target state and does not create new command IDs.

## 3. Exact meaning of `rejected_before_side_effects`

Do not set `rejected_before_side_effects` merely because an exception occurred before a successful response was received. Once any Coordinator or Ledger command may have been sent, a thrown error or timeout is an unknown outcome.

That state is allowed only when authoritative readback proves all relevant command IDs are absent/not applied and no command could still be in flight. If the underlying DO API cannot provide that proof, preserve `uncertain`.

An `admission_in_progress` snapshot found after restart is not automatically rejected or uncertain solely due to age. Recovery must inspect the exact deterministic command IDs and both DO records. Elapsed time alone must not release reservations or occupancy.

## 4. Snapshot identity and stale commercial state

Before integration, resolve the open PR88 question about subscription/assignment revision. The immutable snapshot must bind the exact commercial and routing state that was authenticated at admission time, including at minimum subscription ID, assignment ID, Worker ID, quota Session ID, connection ID, source instance, measurement epoch, and fencing token.

If the D1 schema has authoritative revision/version columns for Subscription and Assignment, capture those values in the canonical snapshot and revalidate them before any DO side effect. If it does not, the schema design must specify an atomic conditional validation strategy or introduce explicit monotonic revision fields in a separately reviewed migration. Do not use a mutable `updated_at` timestamp as a substitute unless its monotonicity and update coverage are proven.

A stale attempt after assignment reassignment, subscription revocation, or expiry must fail closed before creating new DO state. If the state changes after a DO side effect may have begun, do not erase or release that state by guess; mark uncertain and reconcile using the established evidence rules.

## 5. Stable identifiers and command derivation

All identifiers required to replay the saga must be known before the immutable snapshot is inserted, or be derived from it by a documented, versioned deterministic function. This includes the Grant ID and every Coordinator/Quota Ledger command ID.

- Never generate a fresh random command ID on retry.
- Never derive a credential UUID or other customer secret from public order/request identifiers.
- Keep secret credential material out of the snapshot and command logs.
- Hash the complete canonical snapshot and verify it on every read/recovery; do not trust a stored hash without recomputing it.
- Distinguish the customer attempt/request ID from the connection ID, quota Session ID, Grant ID, and individual command IDs.

## 6. Required implementation boundary

Before any D1 migration or runtime integration is proposed, the next design/test slice must demonstrate:

1. CAS-guarded snapshot state transitions with exact row-count handling.
2. Unknown D1 write readback and replay.
3. Concurrent same-snapshot recovery tests.
4. Command-ID/payload idempotency tests for every Coordinator and Ledger command used by admission.
5. A resolved Subscription/Assignment revision strategy.
6. A full snapshot schema/hash fixture proving every replay-critical identifier and deadline is immutable.

## Scope and safety

This review does not choose numeric Grant bytes, TTL, safety margin, pending deadline, reconnect limits, clock high-water policy, or unresolved-balance retention. It does not change Allow partial, Model A, or the fail-closed terminal contract. It does not authorize SQL, migration, runtime, public route, production bindings, secrets, schedulers, Cloudflare resources, deployment, or merge.