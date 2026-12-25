# Stage D3 — Commercial State Binding and Cross-Store Admission Fencing Review

## Status

Documentation-only evidence review for PR88–PR90. It does not authorize a D1 migration, runtime integration, new Durable Object binding, scheduler, public route, numeric Grant policy, production resource, deployment, or merge.

## Executive finding

The existing Coordinator and Quota Ledger provide meaningful same-request replay safety. However, the current commercial D1 schema does not expose a dedicated Subscription revision, and the Assignment `generation` field is not yet bound into the Admission Saga request or Coordinator identity. More importantly, D1 validation and Durable Object mutation are separate atomicity domains: a successful D1 read cannot prevent a Subscription or Assignment lifecycle change immediately afterward.

Therefore, a Snapshot can freeze what was observed, but by itself it cannot guarantee that the observed commercial state remains authorized at the instant a later Durable Object command is applied. This must be solved as a lifecycle fencing protocol before admission integration.

## 1. Verified existing schema

The current initial schema defines Subscription commercial state with `status`, `quota_bytes`, `used_bytes`, `reserved_bytes`, `starts_at`, `expires_at`, `activated_at`, `ended_at`, `created_at`, and `updated_at`. There is no dedicated monotonic Subscription revision/version column in the inspected schema.

`worker_assignments` includes `id`, `subscription_id`, `worker_id`, `account_id`, `generation`, `status`, `operation_type`, `idempotency_key`, and lifecycle timestamps. `generation` is a useful candidate for assignment identity, but the inspected initial schema only enforces status transitions and a unique `(subscription_id, generation)` pair; it does not establish a general immutable revision contract for all relevant fields.

The credential issuance migrations bind credentials to exact `assignment_id` and `worker_id`, and credential issuance checks that the Subscription and Assignment are active. Those checks protect credential insertion at its D1 transaction boundary; they do not atomically fence a later Coordinator or Quota Ledger command.

## 2. Existing replay guarantees confirmed in code

### Connection Coordinator

- `connection-admission-saga.ts` derives stable command IDs as `<requestId>:reserve`, `<requestId>:activate`, and `<requestId>:abort`.
- Command payload hashes include the action and full admission request.
- `connection-coordinator-model.ts` resolves a prior command only when both command type and payload hash match; changed payload under the same command ID is rejected.
- `connection-coordinator-do.ts` applies the model transition and persists the connection record plus command receipt inside `storage.transactionSync`.
- A concurrent replay of the same deterministic command therefore converges to the prior recorded command result, assuming the exact same request identity and payload are reused.

### Quota Ledger

- `admitSession` runs `admitQuotaSession` through a `storage.transactionSync` transition.
- The model checks existing Session and Grant IDs against the same immutable assignment/Worker/source/epoch and first-Grant request fields.
- A same-ID changed payload is rejected; an exact replay returns the existing Session/Grant result.
- Ledger state and outbox changes are persisted in the same synchronous storage transaction.

These guarantees support replay-safe duplicate admission attempts. They do not independently establish that the Subscription/Assignment is still commercially authorized.

## 3. Snapshot fields required for commercial binding

At minimum, the immutable Snapshot must bind:

- Subscription ID, status observed as active, quota limit, start time, expiry time, and a dedicated Subscription admission revision;
- Assignment ID, generation, Worker ID, Account ID, and status observed as active;
- the authenticated credential ID and credential version used for this connection attempt;
- the existing connection/session/Grant/source/measurement identities, fencing token, and all policy deadlines;
- the immutable policy ID/version and canonical hash.

Do not substitute `updated_at` for a revision without proving every authorization-relevant mutation updates it monotonically and atomically. Do not infer Assignment generation immutability merely from its uniqueness constraint.

## 4. Cross-store time-of-check/time-of-use gap

A sequence of `SELECT active Subscription + active Assignment`, followed by Snapshot persistence, followed by Coordinator reserve and Quota Ledger admission still has a race: a Subscription may be revoked/expired or an Assignment may be drained/reassigned after the D1 check but before the Durable Object command.

Rechecking D1 immediately before each command narrows the window but does not remove it. A D1 transaction cannot atomically include a Durable Object transaction. The Coordinator currently validates Worker/connection identity and fencing token, not a current D1 Subscription/Assignment revision. The Quota Ledger currently validates its own Subscription ledger status and quota state, not the current D1 Assignment generation.

Thus a revision field alone is necessary for detecting stale snapshots, but is not sufficient to close the cross-store race.

## 5. Required lifecycle fencing design before runtime integration

Select and prove one serialized authorization boundary. The preferred direction for further design is a per-Subscription Durable Object admission gate (or an equivalent already-existing authoritative gate) that owns the current admission epoch and Assignment generation accepted for new connections.

Required semantics:

1. Every admission carries the immutable Subscription revision/admission epoch and Assignment generation captured in its Snapshot.
2. The gate accepts a new admission only if those values match its current authoritative epoch/generation and the Subscription is open for admission.
3. Subscription revoke/suspend/expiry and Assignment drain/failover must first close or advance the gate using an idempotent, fenced command, then commit the corresponding D1 lifecycle transition. If the gate result is unknown, the D1 lifecycle operation remains pending/uncertain and must not be reported complete.
4. Once the gate has advanced, stale snapshots and stale isolates cannot create new Coordinator reservations or Grants. Existing active connections follow the separately defined drain/revoke behavior; do not silently release their quota or slots.
5. If the D1 commit fails after the gate closes, keep the gate closed until authoritative reconciliation proves whether it is safe to reopen. Do not reopen based only on elapsed time.
6. The gate's epoch/generation update and admission authorization must be atomic within that Durable Object. Its commands must have deterministic IDs, payload hashes, readback, and fencing.

This is a design direction, not an approved implementation choice. Compare it with alternatives only if an existing authoritative serialization mechanism is found in the repository. Do not add a new binding or D1 revision migration before the protocol is reviewed.

## 6. Required tests

- Snapshot created for Subscription revision N and Assignment generation G is admitted only while the gate accepts exactly N/G.
- Revoke or assignment failover racing with admission has one serialized winner: either admission is accepted before the gate closes, or it is rejected after the epoch advances; no stale admission is accepted afterward.
- Lost gate command response is recovered by the same command ID and exact payload, then authoritative readback.
- D1 lifecycle write failure after gate closure leaves admission closed and recoverable, not silently reopened.
- Two concurrent isolates replay one Snapshot and create exactly one logical Coordinator reservation, one Quota Session, and one first Grant.
- Reusing a command ID or Snapshot request ID with changed Subscription revision, Assignment generation, credential version, policy, timestamps, or Grant inputs is rejected.
- Assignment generation changes invalidate old Snapshots; terminal Assignment states cannot authorize new connections.
- Subscription quota/expiry/revocation changes cannot be bypassed by a previously persisted Snapshot.

## 7. Implementation boundary

Before DDL or runtime wiring, deliver a focused protocol decision and test model for the admission gate, including lifecycle ordering, crash recovery, uncertain outcomes, and behavior for already-active connections. Then separately design the minimal schema changes needed to maintain monotonic Subscription admission revision and immutable Assignment generation.

Keep the existing decisions unchanged: Model A (one Grant per connection, no in-connection renewal), Allow partial (any positive granted amount may start Relay), and fail-closed terminal settlement/release. No timeout-based Grant settlement, reservation release, or Coordinator slot release is introduced.

## Scope and safety

This document is evidence/design only. No SQL, DDL, migration, Worker runtime, Durable Object binding, scheduler, public route, customer traffic, secrets, webhook, Cloudflare resource, deployment, production activation, or PR merge.