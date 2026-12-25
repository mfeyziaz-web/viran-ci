# Stage D1: Normal Commerce Assignment and Allocation Audit

**Status:** repository audit and implementation contract only  
**Parent:** PR48 lease-fenced commerce credential issuer  
**Base:** PR48 head  
**Scope:** prove the current boundary between paid commerce intake, normal Worker Assignment, and capacity reservation; define the missing invariants before implementation.  
**Non-goals:** executable schema changes, D1 migrations, live Cloudflare calls, Worker provisioning/deployment, endpoint probes, public routes, Relay, Telegram webhook, scheduler activation, or production activation.

## 1. Executive finding

VIRAN does not yet have a normal commerce Worker allocator.

The current paid-order intake creates a pending Subscription and a durable provisioning Job. The Job Runner claims, retries, and settles that Job. The only implemented service that selects a Worker, creates an Assignment, and reserves capacity is the failover-specific `requestWorkerFailover` flow.

That failover flow cannot be called for a new paid Subscription: it requires a failed/existing Assignment and derives resource demand from that Assignment's existing capacity-reservation Items. A new Subscription has neither.

Therefore the current pipeline must stop before endpoint verification or Credential issuance until a separate normal-allocation contract exists. PR48 fences the Credential issuer, but does not allocate or validate an Assignment's capacity reservation.

## 2. Verified repository facts

### 2.1 Commerce intake has no allocation side effects

- `wallet-checkout.ts` creates the Order and Order Item from the active Product Version. Its Order Item snapshot contains title, quota bytes, duration seconds, unit price, currency, and quantity.
- `order_items` in `migrations/0001_initial_schema.sql` has no resource-demand profile ID, profile version, or resource-demand snapshot.
- `commerce-provisioning-intake.ts` reads only the Order Item's quota and duration snapshots, then atomically creates a pending Subscription and a queued Job.
- The intake implementation explicitly does not allocate a Worker, create an Assignment, issue a Credential, or call Cloudflare.
- `commerce-provisioning-job-runner.ts` only claims a fenced Job lease and provides complete/retry settlement. It does not allocate or provision infrastructure.

### 2.2 The existing allocator is failover-only

`worker-failover.ts` exports `requestWorkerFailover` and requires all of the following:

- `subscriptionId`;
- `failedAssignmentId`;
- a failover idempotency key and reason;
- a freshness policy.

Its source reader requires the existing Assignment and reads that Assignment's `capacity_reservations` and `capacity_reservation_items`. Resource type, unit, accounting mode, requested amount, and consumed amount are inherited from those existing Items. It rejects a source Assignment with no capacity resources.

The failover flow then evaluates replacement Workers against those inherited resource requirements, creates a failover decision and candidate records, inserts a provisioning Assignment and Reservation, writes reserve/commit accounting events, fails the old Assignment, activates the replacement, and writes a failover notification in one D1 batch.

This is a replacement operation. It is not a first-assignment operation and cannot infer a new Subscription's resource demand.

### 2.3 Capacity schema is not yet a resource registry

The current schema has `capacity_pools`, `capacity_reservations`, `capacity_reservation_items`, `capacity_observations`, and accounting events. However:

- `capacity_pools.resource_type` and `unit` are free-text columns, not foreign keys to a canonical Resource Registry.
- `measurement_kind` distinguishes cumulative, delta, and gauge, but does not classify a resource as reservable or telemetry-only.
- `capacity_observations.registry_version` is a stored text value; it does not establish an authoritative Registry record.
- A pool may have a NULL `operational_limit`; failover candidate evaluation rejects unknown limits, and normal allocation must preserve that fail-closed rule.
- The existing capacity schema does not attach a versioned product resource-demand profile to an Order Item or Reservation.

The draft architecture also separates reservable resources from telemetry metrics. That distinction must be represented by an authoritative, versioned Registry before normal allocation can rely on a resource type.

### 2.4 Normal Assignment activation has no equivalent capacity guard

The current database has a failover-specific activation trigger:
`trg_failover_activation_requires_committed_capacity`.

It applies only when `NEW.operation_type = 'failover'`. It requires a matching failover decision, a committed Reservation, a healthy Worker, and valid reservation Items.

No equivalent normal-operation activation guard was found. Consequently, the current schema does not prove that a `normal` Assignment has an exact, committed capacity reservation before it becomes active.

### 2.5 Issuance and Job completion remain downstream checks

- PR48 adds `issueVlessCredentialForCommerceJob`, which verifies the current Job ID, Subscription ID, lock token, processing status, and live lease at the D1 write boundary. It guards rotation, Credential insertion, and lookup-hash insertion.
- The issuer still expects an already active Assignment and matching Worker/Account. It does not create or reserve them.
- `completeCommerceProvisioningJob` requires an active Subscription, active Assignment, and matching active Credential. It does not currently require the parent Order to be in its intended final status or prove the Order Item/Job/Assignment chain as one settlement invariant.

## 3. Approved resource-demand baseline

The implementation must use the previously approved shared resource-demand profile model:

1. All sellable MVP packages use one shared resource-demand profile.
2. The profile is versioned; a published version is immutable.
3. Checkout validates the active profile before wallet debit.
4. Each Order Item stores the profile ID, profile version, and complete resource-demand snapshot.
5. Every Order Item in one checkout uses the same active profile version.
6. Provisioning reads the immutable Order Item snapshot. It never re-resolves the current profile.
7. Changing the active profile affects only future purchases.
8. GB quota and duration are not proxies for infrastructure resource quantities. Missing, unknown, incomplete, or incompatible demand must reject checkout before charging.

The current checkout and Order Item schema do not yet implement this baseline.

## 4. Required normal-allocation contract

A normal allocator must be a separate service with injected dependencies. It must not be hidden inside intake, the Credential issuer, or the failover function.

For one paid Order Item and its current Job lease, it must:

1. Read the immutable resource-demand snapshot from the exact Order Item.
2. Verify Job, Order, Order Item, Subscription, and customer identities from authoritative D1 state.
3. Require the exact Job lease to remain live at every durable state transition.
4. Enumerate only Registry entries explicitly marked reservable and enabled.
5. Require each requested resource to have an exact canonical definition, unit, scope, accounting mode, measurement kind, authoritative operational limit, and attribution contract.
6. Reject NULL/unknown operational capacity, over-capacity pools, stale or invalid capacity evidence, missing pool matches, incompatible units, and unsupported resource types.
7. Evaluate eligible Worker/Account candidates using current health and capacity evidence. Quality policy must be explicit; freshness timestamps are not historical quality measurements.
8. Atomically persist the normal selection decision, candidate evidence, Assignment, Reservation, Reservation Items, and reserve/commit accounting events.
9. Revalidate capacity and the Job lease at the D1 write boundary so concurrent allocators cannot overbook a pool and a stale Job owner cannot reserve or activate capacity.
10. Read back the exact Assignment and Reservation and prove that every Item matches the Order Item's immutable demand snapshot.
11. Activate only after all required Reservation Items are committed and the Worker/Account remain eligible.
12. Return a typed result. No eligible Worker, unknown capacity, lease loss, or ambiguous commit must not be converted to success.

The normal path must not require a failed Assignment or copy resource demand from another Subscription.

## 5. Required database invariants

Before executable integration, define and test these invariants:

- At most one active Assignment per Subscription.
- A normal Assignment cannot become active without a matching normal selection decision and a committed Reservation.
- The Reservation must belong to the same Job, Order Item, Subscription, Assignment, Worker, and Account selected by the allocator.
- Every Reservation Item must match exactly one resource in the immutable Order Item demand snapshot; no missing, duplicate, extra, or unit-converted-by-guesswork Items.
- Measured pools use `occupied = consumed + reserved`; commitment pools use `occupied = committed + reserved`. The same resource is never counted in both modes.
- Unknown/NULL operational capacity blocks new allocation.
- Reservation and accounting-event writes are atomic and idempotent.
- A stale/reclaimed Job token cannot reserve, commit, release, or activate capacity.
- A failed transaction leaves no partial Assignment, Reservation, accounting event, or capacity projection.
- A retry reads back the exact prior result by stable idempotency identity; it does not create a second Assignment or Reservation.

## 6. Required offline test matrix

1. A new Subscription with no prior Assignment can be allocated through the normal path.
2. The normal allocator does not call or depend on `requestWorkerFailover`.
3. Missing resource profile or snapshot is rejected before wallet debit.
4. A changed active profile does not alter an already-paid Order Item snapshot.
5. All Order Items in one checkout use the same profile version.
6. Unknown Resource, non-reservable Resource, incompatible unit, missing pool, NULL operational limit, stale evidence, and over-capacity pool all fail closed.
7. Measured and commitment accounting produce the exact approved event vectors without double counting.
8. Concurrent normal allocations cannot exceed operational capacity.
9. Concurrent retries converge on one Assignment and one Reservation.
10. A normal Assignment cannot become active before its exact Reservation is committed.
11. Lease expiry before, during, and after allocation prevents stale writes; a reclaimed token wins.
12. A failed batch rolls back Assignment, Reservation, accounting events, and pool projections together.
13. Readback mismatches between Order Item, Job, Subscription, Assignment, Worker, Account, profile version, or Reservation block endpoint verification.
14. Existing failover tests continue to pass without changing failover semantics.
15. Credential issuance and Job completion remain downstream of successful Assignment and Reservation readback.
16. Order and Order Item consistency is checked before Job completion.
17. Existing quota, wallet, ledger, and accounting tests remain unchanged and green.

## 7. Recommended implementation slices

Keep these boundaries separate:

1. **Resource Registry and demand-profile persistence:** define canonical resource contracts, reservability, scope, units, measurement kind, accounting mode, and immutable profile snapshots.
2. **Checkout snapshot enforcement:** validate the active profile before wallet debit and persist the full snapshot on each Order Item atomically with payment.
3. **Pure normal allocator contract:** define typed candidate evaluation, capacity eligibility, deterministic ranking, and mock-port tests without D1 writes or Cloudflare calls.
4. **D1 normal allocation transaction:** implement atomic decision, Assignment, Reservation, Items, accounting events, lease fencing, and normal activation guards.
5. **Commerce orchestration integration:** only after the above are proven, connect Job Runner, normal allocator, endpoint evidence, encrypted Intent, PR48 fenced issuer, Resolver readback, and Job settlement.

Do not combine these slices into one PR. Do not start endpoint probing before a valid normal Assignment and its exact Reservation have been read back.

## 8. Explicit safety boundary

This audit authorizes no D1 migration, production binding, Resource Registry publication, capacity pool creation, Cloudflare API call, token or permission change, Worker upload/version/deployment, workers.dev activation, route/domain creation, endpoint probe, Relay route, Telegram webhook, cron, or production activation.

All PRs remain Draft/open/unmerged unless the user explicitly approves a merge.
