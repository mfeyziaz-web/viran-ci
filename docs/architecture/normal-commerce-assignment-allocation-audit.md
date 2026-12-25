# Stage D1: Normal Commerce Assignment and Capacity Allocation Audit

**Status:** audit/design only  
**Parent:** PR53 database-boundary credential issuance lease fencing  
**Base:** PR53 head  
**Scope:** establish whether a paid commerce Job can safely obtain a normal Worker Assignment and atomic capacity reservation before endpoint verification and credential issuance.  
**Non-goals:** runtime allocation, D1 migrations, live Cloudflare API calls, endpoint probes, Worker deployment, routes, Relay, Telegram delivery, cron/webhook activation, or production changes.

## 1. Executive finding

The repository does **not** currently provide a normal-commerce Worker allocator. The existing `requestWorkerFailover` service is specific to replacing an existing Assignment and cannot be called as the normal purchase path.

The repository has useful partial building blocks—capacity accounting, failover candidate evaluation, durable commerce Jobs, resource-demand decisions, endpoint evidence contracts, and fenced credential issuance—but they are not yet composed into a safe normal Assignment lifecycle.

**Conclusion:** do not connect PR53's credential issuer to the Job Runner yet. First implement and test a separate normal-selection/reservation service, but only after the MVP resource-demand profile has at least one genuinely reservable resource with authoritative capacity evidence. At present, no production-reservable Cloudflare resource has been confirmed, so normal allocation must remain fail-closed.

## 2. Current code boundary

### 2.1 Commerce intake and Job Runner

- `commerce-provisioning-intake.ts` creates pending Subscriptions and durable provisioning Jobs from paid Order Items.
- `commerce-provisioning-job-runner.ts` claims Jobs with a lock token and lease, and exposes fenced completion/retry operations.
- The Job Runner currently does not allocate a Worker, create a Reservation, deploy a service, verify an endpoint, or issue a Credential.
- The claimed Job includes Order and Order Item identity, quota/duration snapshots, and Order status, but those values do not constitute a resource-demand snapshot.

### 2.2 Existing Failover is not normal allocation

`worker-failover.ts` requires all of the following:

- an existing failed/source Assignment;
- the source Assignment's existing Reservation Items;
- remaining resource demand derived from those Reservation Items;
- a replacement generation and failover-specific idempotency identity.

Its persisted Decision, Assignment, and Reservation use `operation_type='failover'`. It may be used as a source of separately tested pure candidate-evaluation rules, but its source lookup, generation rules, state transitions, and orchestration must not be reused as normal-purchase lifecycle.

### 2.3 No normal allocator found

At the PR53 base SHA, the service tree contains no dedicated normal commerce allocation service. The existing failover implementation is the only inspected service that creates a Worker Selection Decision, Worker Assignment, Capacity Reservation, Reservation Items, and accounting events together.

A normal path must be a distinct service with `operation_type='normal'`, its own stable idempotency keys, no failed-source Assignment precondition, and a Job-lease identity.

## 3. Resource demand is still a hard prerequisite

The approved MVP product decision is one shared, versioned resource-demand profile for every sellable package. The profile must be snapshotted onto each Order Item at checkout, before wallet debit. A Job Runner must consume that immutable snapshot and must never resolve the currently active profile again.

However:

- the current commerce Order Item/Intake path snapshots quota, duration, and price, not a complete resource-demand profile;
- quota GB and subscription duration do not establish CPU, connection, throughput, queue, or other infrastructure demand;
- the Resource Registry distinguishes reservable resources from telemetry metrics;
- `concurrent_session_slots` and `assignment_commitment_slots` remain candidates, not approved production-reservable resources;
- no technical Cloudflare resource has yet been confirmed as a production-reservable capacity unit with authoritative limit, attribution, atomic reservation, reconciliation, and load-test evidence.

Therefore, a shared profile cannot be populated with guessed resource types or quantities. Until at least one supported resource has a proven unit, authoritative capacity source, accounting mode, assignment attribution, freshness policy, and concurrency/reconciliation tests, checkout/allocation must reject the missing or incomplete profile before charging or creating provisioning state.

## 4. What may be reused from Failover

The following are candidate reusable primitives, subject to extraction and independent tests:

1. Worker and Account active-state checks.
2. Freshness validation for heartbeat, service check, and service success.
3. Rejection of nonzero health-failure counters and stale/future health evidence.
4. Exact Pool matching by resource type, unit, accounting mode, and worker/account scope.
5. The occupied formulas:
   - measured: consumed + reserved;
   - commitment: committed + reserved.
6. Rejection of unknown/null operational limits, over-capacity pools, invalid projections, and insufficient headroom.
7. Deterministic candidate audit records and algorithm/policy versioning.

Do not reuse Failover's source Assignment resource extraction, source generation logic, failure state changes, or failover-only identity and outbox behavior.

The current candidate ranking records `healthBasis: "freshness_proxy_not_historical_quality"`. This is not a measurement of historical latency, success rate, or actual service quality. It cannot be described as a proven best-quality ranking. The product priority—service quality first, capacity second, account distribution later—must remain explicit, and no numeric weights or thresholds may be invented.

## 5. Required normal allocation contract

A future normal allocation operation must receive a validated, immutable resource-demand snapshot and a current Job lease identity. Its logical sequence is:

1. Re-read the Job, Order, Order Item, Subscription, and demand snapshot from D1.
2. Require the exact Job ID, Subscription ID, processing status, lock token, and live lease.
3. Require the Order and Order Item to belong together and remain in the permitted provisioning state.
4. Require the Subscription to be `pending_provision` and to have no active or provisioning Assignment that conflicts with the operation's idempotency identity.
5. Load authoritative Worker/Account state and current endpoint metadata.
6. Evaluate all eligible Workers against every resource in the immutable demand snapshot.
7. Reject a candidate if any required Pool is absent, disabled, stale, incompatible, unknown, over capacity, or lacks headroom.
8. Persist the Decision and candidate audit trail.
9. In one atomic D1 batch, create the normal Assignment in `provisioning`, create its Reservation and all Reservation Items, append all reserve/commit accounting events, and update the Pool projections under guarded concurrency controls.
10. Re-read the exact Assignment and Reservation identities and verify every requested resource has exactly one matching Item and accounting effect.
11. Return a provisioning Assignment; do not activate it merely because capacity was reserved.

The atomic batch must revalidate the Job lease and all capacity predicates at the mutation boundary. Candidate evaluation outside the batch is advisory only. If any resource or Pool fails its guarded write, the entire multi-Pool allocation must roll back. Partial reservation is forbidden.

A stale or reclaimed Job token must not create an Assignment, reserve capacity, commit capacity, or settle an allocation result. An idempotent retry must return the exact existing Decision/Assignment/Reservation after identity and accounting readback; it must not allocate a second set of resources.

## 6. Assignment lifecycle and endpoint/credential ordering

Normal allocation only establishes a provisioning Assignment and capacity reservation. It does not prove that the Worker is deployed or serving VLESS.

The next lifecycle stages remain separate:

- deployment and independent endpoint evidence must prove the exact Account, Script, active Deployment, Version, endpoint, TLS, WebSocket upgrade, and challenge response;
- only verified endpoint evidence may authorize the encrypted Credential Intent;
- the Intent's immutable `endpointRevision` must match the verified evidence;
- PR53's issuer must receive the current Job ID and lock token;
- the Credential must be read back through the ownership-scoped Resolver;
- Intent issue and Job completion must remain fenced by the same live lease.

The current Intent store has an additional fencing concern: its lease predicates use the caller-provided `now` value, rather than the database clock used by PR53's credential issuer. Both Intent persistence and Intent issue transitions must be reviewed and hardened at their own D1 mutation boundaries before the orchestrator relies on them. A prior caller-side check is insufficient.

The current Job completion query also needs a separate settlement audit: it verifies an active Subscription, Assignment, and matching active Credential, but does not yet enforce all Order/Order Item consistency and final Order-state requirements recorded in the PR47 orchestration plan.

## 7. Required invariants and offline test matrix

A future implementation must test at least:

1. Missing, malformed, incompatible, or unpublished demand snapshot blocks allocation.
2. Checkout rejects an invalid/missing profile before wallet debit and before paid Order/Job creation.
3. Every Order Item in one order references the same active profile version.
4. A later profile activation cannot change an existing Order Item snapshot.
5. No Assignment or Reservation is created when no authoritative reservable resource exists.
6. No candidate passes with a null/unknown operational limit, stale evidence, disabled Pool, mismatched unit/mode/scope, or over-capacity projection.
7. A candidate with one insufficient required Pool is rejected even if all other Pools have headroom.
8. Candidate ranking cannot compensate for failed eligibility or missing capacity.
9. Two concurrent Jobs cannot reserve the same remaining headroom beyond the Pool limit.
10. A lease that expires or is reclaimed before the write batch cannot create an Assignment or Reservation.
11. A lease lost during the batch rolls back Decision, Assignment, Reservation, Items, Events, and Pool projections together.
12. Replaying the same Job/idempotency identity returns the exact existing allocation without duplicate accounting effects.
13. A conflicting identity or changed demand snapshot is rejected, not silently replayed.
14. Reservation and Assignment remain in provisioning/pending states until deployment and endpoint proof are complete.
15. Existing measured/commitment accounting invariants and late-report reconciliation remain green.
16. No customer-facing config contains Cloudflare account email/ID, internal resource IDs, tokens, or administrative metadata.

Use isolated SQLite/D1 migration integration tests and deterministic concurrent/failure-injection tests. Do not use production D1 or real Cloudflare resources.

## 8. Recommended implementation slices

Keep the next work separate:

1. **Reservable resource evidence gate:** prove at least one MVP resource and its operational capacity contract; otherwise keep allocation blocked.
2. **Demand-profile persistence:** add the versioned shared profile and immutable Order Item snapshot, with checkout-before-debit tests.
3. **Pure normal candidate evaluator:** extract only proven reusable eligibility/Pool logic and test it independently from Failover.
4. **Fenced normal allocation service:** atomic normal Decision/Assignment/Reservation/Items/Events/Pool updates, with multi-pool concurrency and rollback tests.
5. **Intent-store lease hardening:** use database-clock fencing for persist and issue transitions.
6. **Offline Job Runner orchestration:** compose allocation, endpoint evidence mocks, Intent, PR53 issuer, Resolver readback, and fenced settlement only after the preceding boundaries pass.

Do not combine these slices into one implementation PR. In particular, do not connect the Job Runner to an allocator whose resource demand or authoritative capacity is still unknown.

## 9. Explicit safety boundary

This audit changes no runtime code or migration. It authorizes no live Cloudflare API call, token/permission change, Worker upload/version/deployment, DNS/route/domain change, endpoint probe, D1 production binding, Durable Object namespace, Relay, Telegram webhook, cron, or production activation.

All PRs remain Draft/open/unmerged unless the project owner explicitly approves a merge.
