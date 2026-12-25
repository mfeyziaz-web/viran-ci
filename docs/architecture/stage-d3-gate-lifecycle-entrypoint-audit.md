# Stage D3 — Admission Gate Lifecycle Entry-Point Audit

## Status

Evidence audit only, stacked after PR92. This document does not authorize implementation, D1 DDL/migrations, Worker runtime changes, a new Durable Object binding, schedulers/alarms, public routes, customer traffic, Cloudflare resources, deployment, production activation, or merge.

Existing decisions remain unchanged: Model A (one Grant per connection, no in-connection renewal), Allow partial (any positive Grant may start Relay), and fail-closed handling of uncertain Grant settlement and Coordinator release.

## Executive findings

Direct inspection of the current lifecycle code identifies four requirements that the Gate protocol must cover explicitly:

1. Operator suspension currently changes D1 Assignment, Quota Lease projection, Credential, and Subscription state in one D1 batch. It does not call a Connection Coordinator or Quota Ledger Durable Object. Its existing test deliberately verifies that the revoked D1 Quota Lease retains its remaining bytes and held reservation; this is not evidence that the DO-side Grant or active connection has been closed.
2. Failover currently selects and activates a new Assignment in one D1 batch, but it does not participate in an Admission Gate and does not directly revoke the source Assignment's credentials or DO-side active connection. The old Assignment terminal trigger releases its capacity reservation; that is a separate accounting effect.
3. A Worker status transition to `unhealthy`, `disabled`, or `deleted` invokes a D1 trigger that directly marks all live Assignments for that Worker as `failed`. This database-triggered lifecycle path bypasses any service-level Gate call unless it is redesigned.
4. Failover reads Subscription/Assignment state before candidate evaluation, then later writes a D1 batch. The final batch does not include a compare-and-swap predicate that proves the Subscription is still active and the source Assignment is still in the exact previously read state before inserting/activating the new Assignment. The failover activation trigger verifies target Worker health and committed capacity, but the inspected trigger does not verify that the Subscription is still active. This is a concrete stale-read race to close.

## 1. Operator suspension path

Source: `src/services/subscription-operator-transitions.ts`.

`suspendSubscription` validates operator permission and reads the Subscription status. It then executes one D1 batch which:

- changes `provisioning`, `active`, and `draining` Assignments to `revoked`;
- changes active D1 `quota_leases` to `revoked` and sets `closed_at`;
- revokes active `subscription_credentials`;
- inserts the reasoned audit record;
- changes the Subscription from `active` to `suspended`.

The final Subscription update is conditional on `status = 'active'`, and the D1 batch is atomic. The service itself does not invoke Coordinator, Quota Ledger, or Admission Gate APIs.

The terminal Assignment trigger `trg_worker_assignment_terminal_release_capacity` creates accounting evidence and releases capacity reservations when an Assignment becomes `ended`, `failed`, or `revoked`. This is why the suspension batch can satisfy the D1 suspension trigger's requirement that no live Assignment or pending/committed capacity reservation remains.

`test/subscription-operator-transitions.test.ts` asserts the D1 Subscription is suspended, Assignment/Lease/Credential are revoked, but `quota_leases.remaining_bytes` and `reservation_held_bytes` remain 400. The test therefore confirms that suspension does not write off the outstanding Quota Ledger reservation. It does not test whether a live Coordinator connection or DO Grant has been revoked/settled.

Gate implication: suspension must close admission before this D1 batch. After Gate closure and ticket barrier, the D1 batch can revoke commercial access and Assignment state. Existing active Coordinator/Relay/Quota DO state must remain separately tracked; do not treat D1 Lease status `revoked` or Assignment terminal state as proof that the DO connection closed or Grant settled.

## 2. Failover path and stale-read race

Source: `src/services/worker-failover.ts`.

`requestWorkerFailover` reads the source Assignment and Subscription, validates the Subscription as active and quota/time eligibility, reads candidates and capacity pools, then calls `executeCandidate`.

`executeCandidate` constructs one D1 batch which records the decision/candidates, inserts the next-generation Assignment as `provisioning`, creates and commits its capacity reservation, changes the source Assignment from `active`/`draining` to `failed` when applicable, activates the target Assignment, and inserts the notification outbox event.

The source Assignment terminal trigger releases its capacity reservation as part of the same D1 transaction. This preserves capacity accounting; it does not close an existing Coordinator connection or settle its DO Grant.

Race: if suspension commits after `readSource` but before the failover batch, the failover batch has no Subscription status CAS and no exact source Assignment status/generation CAS protecting the new Assignment insertion/activation. The source update may affect zero rows if suspension already revoked it, while the subsequent target activation can still run. The inspected `trg_failover_activation_requires_committed_capacity` checks target Worker health, decision identity, and committed capacity, but not `subscriptions.status = 'active'`. Thus a target Assignment could potentially be activated after the Subscription has become suspended. This requires a deterministic regression test before any runtime integration.

Gate implication: failover is a lifecycle transition, not just another assignment allocation. It must close the Subscription Gate before mutating the source/target Assignment lifecycle. The target Assignment must not become admission-eligible until the exact new Assignment generation and Worker binding are installed in the Gate and the Gate is explicitly reopened.

Required D1 guard even with a Gate: the failover batch must also use exact source status/generation and Subscription state predicates (or a reviewed equivalent transaction guard). The Gate serializes admission versus lifecycle; D1 CAS prevents stale lifecycle workers from committing after a competing D1 transition. Neither control replaces the other.

## 3. Database-triggered Worker terminal health path

Source: `migrations/0001_initial_schema.sql`, trigger `trg_worker_terminal_health_fails_assignments`.

When a Worker changes to `unhealthy`, `disabled`, or `deleted`, this trigger directly updates every `provisioning`, `active`, or `draining` Assignment for that Worker to `failed`. The Assignment terminal trigger then releases each corresponding capacity reservation.

This is a separate lifecycle entry point from `requestWorkerFailover`; it can fail multiple Assignments across multiple Subscriptions in one Worker status update. A Gate design that assumes all lifecycle changes originate in `suspendSubscription` or `requestWorkerFailover` is incomplete.

Required architectural change before Gate runtime work: no database trigger may directly terminalize an Assignment in a way that bypasses per-Subscription Gate closure. The Worker health transition must instead create durable lifecycle intents/outbox entries for affected Subscriptions, and a fenced orchestrator must close each Subscription Gate and resolve its admission tickets before applying the corresponding Assignment terminal transition. Alternatively, prove another serialization boundary that covers every affected Subscription before the Worker status change. Do not rely on an asynchronous notification after the Assignment has already been failed.

The Worker health update itself must have an explicit state protocol: if Gate closure for any affected Subscription is unknown, the Worker transition cannot be represented as fully reconciled. A batch that changes the Worker to terminal and lets the trigger fail Assignments first would violate the intended Gate ordering.

## 4. Gate protocol refinements

PR92's per-Subscription Gate remains a candidate design, but these additional rules are required:

1. Enumerate and route every source of Subscription/Assignment admission eligibility changes through one lifecycle protocol: operator suspend/cancel/reactivate, expiry/exhaustion, failover, manual Assignment changes, Worker terminal health propagation, and any automated repair/reconciliation path.
2. D1 triggers that mutate Assignment eligibility must be removed/replaced or changed to create durable lifecycle intent only. They must not bypass Gate closure.
3. Lifecycle intent creation must be durable and idempotent. For a Worker terminal transition affecting multiple Subscriptions, create one deterministic intent per affected Subscription and do not claim all affected Assignments are terminal until each Gate barrier and D1 CAS is reconciled.
4. Every lifecycle D1 write must have exact source-state predicates: Subscription status/revision and Assignment ID/generation/status. Zero changed rows is a conflict/re-read outcome, not success.
5. Failover must keep the Gate closed while selecting/reserving/activating the new Assignment. Gate reopening requires authoritative readback of the new active Assignment, matching Worker/account, committed capacity, credential binding, and the intended Subscription admission state.
6. Operator suspension can revoke D1 Credentials and Quota Lease projections after the Gate barrier, but unresolved DO Grant reservations remain held. Active connection revocation/closure must use its own evidence-backed workflow and must not be inferred from D1 status changes.
7. Existing active connections need an explicit policy per lifecycle event. Gate closure only blocks new admissions; it does not close the old Coordinator slot, settle its Grant, or release quota/capacity.

## 5. Required regression and race tests

- Suspension racing with admission: Gate close wins or admission ticket wins; no admission ticket can be created after close; D1 suspension waits for earlier tickets.
- Failover racing with suspension: exactly one lifecycle operation wins; a target Assignment cannot become active for a suspended/cancelled Subscription.
- Failover source Assignment changed to `revoked` after initial read: stale failover batch is rejected by CAS and cannot activate a target.
- Failover source generation changed after initial read: stale failover batch is rejected.
- Worker terminal health transition affecting multiple Subscriptions: durable per-Subscription intents are created; each Gate closes before its Assignment becomes terminal.
- Worker terminal health trigger cannot mutate Assignment eligibility before Gate closure.
- Lost Gate response and lost D1 batch response recover by deterministic IDs and authoritative readback.
- Suspension test confirms D1 projection revocation does not imply DO Grant settlement or Coordinator closure; unresolved reservation remains held.
- Failover test confirms source capacity release and new target capacity commitment are accounted independently of existing active connection state.
- A stale lifecycle worker cannot reopen a Gate or overwrite a newer Assignment generation.

## 6. Open decisions retained

- Existing active connection behavior after suspension/cancellation: immediate evidence-backed revoke, bounded drain, or continue until natural terminal event.
- Existing active connection behavior after failover: drain on old Worker, continue until terminal, or revoke through a defined terminal-evidence path.
- Whether Worker terminal status must be delayed until all affected Subscription Gates have closed, or whether Worker has a separate `terminal_pending` state and an explicit reconciled terminal state.
- Exact durable outbox/intent ownership and retry/uncertain-state operator escalation.
- Complete list of all D1 writers and triggers that can mutate Subscription status, Assignment status/generation, Credential status, or Worker terminal status.

No numeric Grant policy, pending timeout, automatic uncertain-state cleanup, reservation writeoff, or Coordinator slot release policy is selected here.

## Safety boundary

Evidence/design only. No SQL, DDL, migration, Worker runtime, Durable Object binding, scheduler, public route, customer traffic, secret, webhook, Cloudflare resource, deployment, production activation, or merge.