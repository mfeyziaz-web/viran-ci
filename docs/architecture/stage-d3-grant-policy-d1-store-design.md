# Stage D3 — Durable Grant Policy Catalogue and Snapshot Store Design

## Status

Design-only proposal based on the existing Grant policy snapshot contract and D1 patterns in migrations 0053–0054. This document proposes table responsibilities, transaction boundaries, state transitions, and implementation/test order. It does not create SQL, migration, runtime code, bindings, secrets, routes, schedulers, Cloudflare resources, or deployments.

Approved behavior carried forward:
- Model A: one Grant per connection; no in-connection renewal.
- Allow partial: any positive Ledger-issued Grant may start Relay; no minimum granted-byte threshold.
- Grant size and TTL numeric values remain unapproved.
- No timeout-based Grant settlement, reservation release, or Coordinator slot release.

## 1. Design goals

1. A policy version used for a new connection attempt is selected only by trusted Worker-side code.
2. Published policy content is immutable.
3. Exactly one active policy pointer exists for the policy family used by Relay admission.
4. Every admission attempt has one durable immutable snapshot, persisted before Coordinator or Quota Ledger side effects.
5. Retries after isolate restart replay the same policy version, byte request, timestamps, identities, lease, and fencing token.
6. Unknown D1 or Durable Object outcomes remain uncertain until readback establishes the exact state.
7. No database state transition can turn an uncertain attempt into a clean rejection or free a Grant/Coordinator reservation by elapsed time alone.

## 2. Proposed D1 entities

The following are logical table proposals, not approved SQL DDL.

### A. `relay_grant_policy_versions`

One row per policy family/version.

Proposed columns:
- `policy_id`, `policy_version`: composite primary key;
- `schema_version`;
- `status`: draft, published, retired;
- `requested_bytes`, `minimum_requested_bytes`, `maximum_requested_bytes`;
- `grant_ttl_ms`, `lease_safety_margin_ms`, `reporting_grace_ms`;
- optional `minimum_granted_bytes`: must be absent/null under the currently approved Allow partial behavior; no minimum check may be inferred;
- `content_hash`: hash of canonical policy content;
- `created_at`, `published_at`, `retired_at`.

Rules:
- Draft content may be edited only while status is draft.
- Publishing validates the complete supported schema, safe-integer values, and internal consistency. It freezes all policy content fields.
- Published content fields can never be updated. Retirement changes lifecycle status only; it does not edit content.
- Allowed lifecycle is draft → published → retired. No reverse transition.
- No deletion. Historical versions remain auditable.
- A policy version may be published only once. A published version cannot be republished after retirement.
- Numeric columns may be nullable while draft, but must be complete before publication. This avoids inventing defaults before product approval.

### B. `relay_grant_policy_activation`

A singleton active pointer, separate from immutable policy content.

Proposed columns:
- `singleton_id` fixed to 1;
- `policy_id`, `policy_version`;
- `revision` monotonically incremented;
- `updated_at`.

Rules:
- Exactly one row represents the active pointer; no active row means admission fails closed.
- The referenced policy version must be published.
- Pointer change uses compare-and-swap on the expected revision, in one D1 atomic batch/transaction with the new pointer values.
- The pointer update must fail if the target is missing, draft, or retired.
- Policy retirement and pointer replacement must be coordinated atomically so no new snapshot can resolve a retired version.
- Existing snapshots are independent of this pointer and remain valid for retries.

### C. `relay_grant_admission_snapshots`

One durable row per connection-attempt request.

Proposed columns:
- `snapshot_id` primary key;
- `request_id` unique;
- `schema_version`;
- `policy_id`, `policy_version`;
- `canonical_snapshot_json` (canonical, bounded, validated JSON);
- `snapshot_hash`;
- identity columns: subscription, assignment, Worker, connection, quota Session, source instance, measurement epoch, Grant ID;
- policy/time columns: requested bytes, issued-at, expiry, reporting cutoff, pending expiry, Coordinator lease expiry, safety margin;
- fencing token;
- `status`: prepared, admission_in_progress, admitted, rejected_before_side_effects, uncertain;
- `created_at`, `updated_at`, `admitted_at`, `rejected_at`, `uncertain_at`.

Rules:
- Snapshot identity, policy version, canonical JSON, hash, byte/time values, and fencing token are immutable after insert.
- Status and status timestamps are the only mutable fields.
- No delete; retain history until a separately approved retention policy exists.
- Unique request ID prevents multiple snapshots for the same attempt.
- Foreign key binds policy ID/version to an existing policy version; snapshots may reference published or retired versions because a previously published snapshot remains valid after retirement.
- A snapshot must never contain a credential UUID, VLESS config, Cloudflare account identifier, API token, or other secret.
- Hash is computed in trusted application code over a versioned canonical fixed-field representation. SQLite JSON validity is only structural; it is not proof of canonical ordering or hash correctness. Every read/retry verifies both canonical content and hash in application code.

## 3. Snapshot state machine

`prepared` → `admission_in_progress` → `admitted`

Other allowed transitions:
- `prepared` → `rejected_before_side_effects`: only if no Coordinator or Ledger command has been attempted.
- `admission_in_progress` → `rejected_before_side_effects`: only if durable evidence proves neither Coordinator nor Ledger side effects occurred. This transition should be rare; unknown outcomes do not qualify.
- `admission_in_progress` → `uncertain`: any command timeout, thrown transport error, ambiguous readback, or partial cross-DO outcome.
- `uncertain` → `admitted`: only after readback proves matching Coordinator active and matching open Quota Session/Grant.
- `uncertain` → `rejected_before_side_effects`: prohibited unless authoritative readback proves no side effect could have occurred and all relevant commands are known not applied. Prefer keeping uncertain if proof is incomplete.

Terminal state rules:
- `admitted` is terminal for this admission attempt.
- `rejected_before_side_effects` is terminal and must prove no side effects.
- `uncertain` is not a terminal business outcome and must not be silently expired, deleted, or converted by a timer.
- A snapshot state change does not itself settle a Grant or close/release a Coordinator slot.

## 4. Transaction and call ordering

### New attempt

1. Authenticate the customer and resolve authoritative subscription, assignment, Worker, and quota identity from server-side records.
2. Allocate stable request, connection, quota Session, Grant, and source-instance identities; do not accept these policy or timing values from the customer.
3. Read the active policy pointer and referenced published policy version consistently.
4. Capture one trusted Worker-side epoch-millisecond issue time.
5. Calculate pending expiry, Grant expiry, reporting cutoff, and Coordinator lease using the immutable policy and authoritative Subscription/Coordinator constraints. Enforce `grantExpiry <= min(subscriptionExpiry, coordinatorLeaseExpiry - safetyMargin)`.
6. Canonicalize the complete snapshot, calculate its hash, and validate all IDs, integers, overflow, and cross-field relations.
7. Insert the snapshot as `prepared`. On unique request conflict, read the existing row and compare the complete canonical snapshot; identical means replay, different means idempotency conflict.
8. Update state to `admission_in_progress` before invoking the Coordinator.
9. Invoke Coordinator reservation and Quota Ledger admission using only the persisted snapshot values and deterministic command IDs.
10. Read both Durable Objects back. Mark `admitted` only after exact identity/fencing/Grant verification and successful Coordinator activation.
11. On unknown or partial outcomes, mark `uncertain` and preserve all reservations/occupancy. Recovery reads the same snapshot and the same DO identities; it never re-resolves the active policy or captures new timestamps.

### D1 atomicity boundary

D1 can atomically persist policy/pointer/snapshot rows within D1 operations. It cannot provide a distributed transaction with Coordinator and Quota Ledger Durable Objects. The design must not imply otherwise.

The activation pointer update must use a conditional revision check and verify target policy lifecycle. Snapshot insertion and its initial state are one atomic D1 write. Marking `admission_in_progress` is durable before the first DO command. Every DO result that may have been applied but was not authoritatively read back leaves the snapshot uncertain.

A crash after snapshot insertion but before any DO command is recoverable by replaying the prepared snapshot. A crash after `admission_in_progress` but before the first command is conservatively uncertain until readback confirms no effects; it must not be treated as an ordinary new attempt.

## 5. Policy publication and activation

Proposed administrative lifecycle:
1. Create a draft version with no implicit numeric defaults.
2. Validate complete schema and policy consistency.
3. Publish once; immutable content hash is stored.
4. Atomically update active pointer using expected revision.
5. Retire the prior active version only after pointer replacement is committed, with lifecycle operations designed so there is never a pointer to a retired version.
6. Existing snapshots keep referencing their exact version and remain replayable.

This document does not authorize an admin UI, Telegram command, API, or policy editing capability. The first implementation may seed a policy only through a controlled migration/fixture or trusted internal setup path, after separate review. No numeric policy should be seeded until its values are approved.

## 6. Important consistency and security details

- Do not use D1 wall-clock defaults to select issue time. The trusted Worker boundary captures time once and persists it.
- Do not compute a new expiry on retry.
- Do not let request body fields override policy, clock, lease, or snapshot values.
- Do not derive requested bytes from package GB quota, duration, buffer sizes, or transport chunk limits.
- Do not set a minimum granted-byte threshold: current approved behavior is Allow partial.
- Snapshot hash must bind the policy version, all identity fields, all byte/time fields, pending/lease deadlines, fencing token, and schema version.
- Use strict canonical serialization with explicit null/absent handling; reject unknown schema fields.
- D1 uniqueness and immutability triggers protect history, but application readback must still verify hash and identity.
- A policy activation race is resolved by the one pointer read used to construct the snapshot. Once snapshot is persisted, later activation cannot change it.
- A policy retired between pointer read and snapshot insert must be handled with a transactionally consistent policy read/insert or a publication/retirement guard. Do not rely on two unrelated D1 requests without concurrency control.
- No raw `confirmClose`, timeout, Grant expiry, or policy state transition may be exposed as an operator force-release path.

## 7. Implementation slices and required tests

### Slice 1 — Pure policy and canonical snapshot module
- Strict policy schema validation.
- Draft/published/retired transition rules.
- Canonical serializer and stable SHA-256 hash.
- Deadline calculation with safe-integer/overflow guards.
- Partial Grant remains allowed for any positive Ledger amount.
- Tests for unknown fields, missing values, integer bounds, null handling, stable hash, changed-field conflict, expiry boundaries, and safety margin.

### Slice 2 — D1 policy catalogue
- Additive migration only after schema review.
- Draft editing guard, publish immutability, no-delete, retirement guard.
- Singleton active pointer and compare-and-swap activation.
- Atomic policy publication/activation tests and concurrent activation conflict tests.

### Slice 3 — D1 snapshot store
- Additive migration with unique request ID and policy-version FK.
- Immutable snapshot fields and guarded state transitions.
- Insert/readback reconciliation tests, unknown insert result simulation, duplicate identical snapshot replay, changed snapshot conflict, no-delete.
- Verify D1 transaction behavior for pointer read + snapshot insert under concurrent retirement/activation.

### Slice 4 — Admission integration (not yet authorized by this design)
- Resolve policy and snapshot in trusted internal Worker path.
- Persist before Coordinator reserve.
- Pass only persisted values into existing Saga.
- Add restart/retry and unknown DO result tests.
- Preserve Coordinator/Quota Ledger fail-closed semantics.
- Do not wire public VLESS route until the entire admission/terminal lifecycle is independently reviewed.

## 8. Open questions that remain open

These are not silently decided by the schema proposal:
- Numeric requested-byte target, minimum and maximum.
- Numeric Grant TTL and maximum TTL.
- Numeric lease safety margin and pending reservation deadline.
- Whether to keep one policy family for all connections or later support distinct policy families by product/Worker class.
- Whether policy publication is initially migration-seeded or requires a restricted admin operation.
- Whether a durable clock high-water mark is required after Cloudflare runtime clock behavior is tested.
- Unresolved Grant/Session retention and escalation policy.
- Whether snapshot identity needs an explicit subscription revision/credential revision to reject a stale attempt after a reassignment.

## 9. Explicit scope guard

This design does not approve or perform:
- numeric policy activation;
- SQL DDL or migration;
- D1 or Durable Object creation;
- runtime code or Relay admission integration;
- public VLESS route or customer traffic;
- automatic Grant settlement or reservation/slot release;
- reconnect backoff/rate limits;
- secrets, bindings, webhooks, schedulers, routes, Cloudflare resources, or deployment;
- PR merge.

Any implementation PR must remain Draft until its tests and exact-head CI are fully green and it has been separately reviewed. No PR is to be merged without explicit user approval.
