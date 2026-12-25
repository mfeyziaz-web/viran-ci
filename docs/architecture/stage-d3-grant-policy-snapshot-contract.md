# Stage D3 — Grant Policy Authority and Immutable Snapshot Contract

## Status and scope

This document turns the PR83 audit into an implementation contract. It does not choose numeric Grant limits, TTL, reconnect backoff, or unresolved-retention periods. It is documentation-only: no runtime, SQL, migration, binding, secret, route, webhook, scheduler, Cloudflare resource, or deployment change.

Approved product behavior remains **Model A: one Byte Grant per connection, with no renewal inside that connection**. A customer whose Grant ends must establish a new connection, but a new admission must not bypass an unresolved prior Grant or occupied Coordinator slot.

## 1. Trust boundary

The public VLESS request and customer-controlled data must never supply or override any of:

- policy ID or version;
- requested/minimum/maximum Grant bytes;
- Grant TTL;
- issued, expiry, reporting-cutoff, pending, or lease timestamps;
- clock source or policy activation state.

The policy resolver and snapshot creator must run only in the trusted Worker-side admission path, after authenticated subscription/assignment identity has been established and before Coordinator reservation or Grant issuance.

A structurally valid `AdmissionSagaRequest` is not proof of policy authority. The current `validRequest` check validates numeric shape and time relationships but does not establish who selected those values. The public route must not be allowed to construct or pass an arbitrary trusted request.

## 2. Versioned policy catalogue

### Required record shape

A published policy version must be immutable and contain at least:

- `policyId`: stable policy family identifier;
- `policyVersion`: monotonically increasing or otherwise uniquely ordered immutable version;
- `status`: draft, active, or retired (only active versions may create new snapshots);
- `requestedBytes`: target requested amount;
- `minimumRequestedBytes` and `maximumRequestedBytes`;
- `minimumGrantedBytes`: minimum partial Grant amount acceptable for starting Relay, if product chooses to enforce one;
- `grantTtlMs`: requested lifetime;
- `leaseSafetyMarginMs`: time reserved between Grant expiry and Coordinator lease expiry;
- `reportingGraceMs`: retained as the existing compatibility value unless separately approved;
- schema/version metadata sufficient to reject unknown policy formats.

No numeric values for these fields are approved here. In particular, this contract does not derive them from package quota, subscription duration, connection speed, Worker capacity, or VLESS frame/chunk sizes.

### Publication rules

1. Draft policy may be edited; published policy versions may not.
2. Activation changes one authoritative active-version pointer atomically.
3. Retiring a version prevents new snapshots but does not invalidate already persisted snapshots.
4. A retry resolves its existing snapshot by stable request ID; it never consults the current active pointer again.
5. Missing, malformed, unknown, retired-for-new-request, or incompatible policy fails closed before Coordinator reservation and before Grant creation.

A versioned D1 catalogue with an atomic active pointer is the proposed durable authority. The repository currently has no demonstrated Grant policy catalogue or snapshot store, so its schema and transaction boundary must be designed and reviewed separately before implementation.

## 3. Immutable admission snapshot

Before calling `admitConnection`, the trusted path must create or load one immutable snapshot for the connection-attempt request ID.

The snapshot must bind:

- schema version;
- request ID and a unique policy snapshot ID;
- policy ID and exact policy version;
- requested bytes and all policy limits needed to validate the result;
- issued-at, expiry, and reporting-cutoff timestamps;
- subscription, assignment, Worker, connection, quota-session, source-instance, and measurement-epoch identities;
- Coordinator fencing token and lease expiry;
- the effective minimum-granted-bytes rule, if one is approved.

The snapshot is an internal server-side record, not a customer-visible token. It contains no credential UUID, VLESS config, Cloudflare account identifier, or secret.

### Persistence and retry contract

A process-local object is insufficient: an isolate restart or lost response must not cause the active policy or current clock to generate a different Grant request.

The target sequence is:

1. Authenticate and resolve authoritative subscription/assignment/Worker state.
2. Allocate stable attempt identities and request ID.
3. Resolve the active policy once and capture the trusted issue time once.
4. Calculate and validate the complete snapshot.
5. Persist the snapshot under a unique request ID with an immutable canonical payload hash.
6. Only after durable persistence, begin Coordinator reservation and the existing admission saga.
7. On retry, load the stored snapshot and replay exactly those values; do not recalculate timestamps or resolve the active policy.
8. If the same request ID is presented with different identity, policy version, bytes, timestamps, lease, or snapshot hash, return an idempotency conflict and do not mutate Coordinator or Ledger state.

The snapshot store needs an explicit state model (at minimum prepared, admission-in-progress, admitted, rejected-before-side-effects, and uncertain) and readback/reconciliation rules. It must not claim rejected-before-side-effects after a Coordinator or Ledger command may have succeeded. Cross-system atomicity between D1 and Durable Objects is not assumed; the saga must preserve uncertainty on unknown outcomes.

The current Coordinator command payload hashes include the `AdmissionSagaRequest`, and the Quota Ledger retry compares Grant bytes and timestamps. However, the current records do not persist `policyId`, `policyVersion`, or a durable policy snapshot. That gap must be closed before policy-driven admission is wired into the runtime.

## 4. Canonical idempotency binding

The persisted snapshot hash must be computed from a versioned canonical representation, not from caller-controlled object serialization.

Requirements:

- fixed schema version and fixed field ordering;
- explicit distinction between absent, null, and numeric zero;
- integer timestamps and byte counts only;
- reject unknown fields rather than silently dropping them;
- hash includes policy ID/version, all identity fields, all byte/time values, lease, and applicable minimum-grant rule;
- store both the immutable snapshot and its hash; verify both on every retry/readback;
- same request ID + same canonical snapshot replays; same request ID + changed snapshot conflicts.

The existing SHA-256 payload hashing in the admission saga is a command idempotency mechanism, not a substitute for durable policy provenance. The implementation must preserve existing command IDs/fencing semantics and add policy snapshot verification without weakening them.

## 5. Time authority and deadline calculation

### Authority

The Worker-side trusted admission boundary captures one integer Unix-epoch-millisecond issue time for a new attempt. Client timestamps are ignored. The same snapshot timestamps are passed through Coordinator and Ledger commands; they are not independently recomputed in each service.

The bridge currently calls `Date.now()` during Relay operation, while admission, Ledger, and terminal orchestration can receive different clock functions or timestamps. Before runtime integration, time access must be made explicit and injectable so tests can prove which clock is authoritative. A process-local monotonic clock cannot be persisted across isolates and must not be compared directly with persisted epoch timestamps.

### Deadline constraints

For a newly created snapshot:

- `issuedAtMs` equals the captured trusted issue time;
- `expiresAtMs` is strictly greater than `issuedAtMs`;
- `expiresAtMs` does not exceed subscription expiry;
- `expiresAtMs` does not exceed Coordinator lease expiry minus the approved safety margin;
- pending reservation expiry, Grant expiry, and Coordinator lease expiry remain distinct concepts;
- reporting cutoff remains `expiresAtMs + 600_000` under the current model contract. The 600,000 ms value is only the existing report grace window; it is not Grant TTL, reservation release, retention, or write-off authority.

No policy may extend a Grant past the subscription or connection lease. Invalid/overflowing arithmetic, non-safe integers, or contradictory deadlines reject before Coordinator reservation.

### Clock anomalies

The design must define and test behavior for a wall clock that moves backward, jumps forward, is invalid, or differs between a retrying isolate and the original attempt. Retry must use the persisted original snapshot, not a new time sample. Any runtime check that cannot establish a valid current time fails closed; it must not settle a Grant or release a Coordinator slot.

Whether a durable high-water mark is required to detect backward time is an unresolved implementation decision. It must be evaluated against the actual Cloudflare Worker/DO clock behavior rather than assumed.

## 6. Partial quota and minimum Grant behavior

The Ledger currently grants `min(requestedBytes, availableQuota)`. This safely caps the reservation at available subscription quota, but can produce a Grant smaller than the policy target.

Before implementation, product/architecture must choose one of these explicit semantics:

- **Allow partial:** any positive amount returned by the Ledger may start Relay; the minimum policy amount applies only to requested bytes.
- **Enforce minimum granted:** the Ledger must atomically reject without creating a Session/Grant or changing reserved bytes when available quota is below the approved minimum. A pre-read of available quota outside the Ledger is not authoritative and is race-prone.

Do not create a Grant, then attempt an unsafe compensating release merely because the returned amount is below a minimum. No minimum-granted amount is approved by this document.

## 7. Customer reconnect behavior

- Grant exhaustion or expiry terminates that connection; there is no second Grant on the same connection.
- The client may reconnect with a new connection-attempt ID.
- A new attempt must pass normal policy resolution and Coordinator admission.
- An unresolved Grant, uncertain Session, or occupied Coordinator record is not cleared by retry, reconnect, elapsed reporting grace, or client assertion.
- Do not automatically settle, release reserved bytes, or free a Coordinator slot based on timeout or local WebSocket close.
- Client backoff/rate limits are a separate policy decision and remain unconfigured until supported by operational evidence.

## 8. Required test contract

Pure tests must be added before runtime wiring:

1. Missing, unknown, retired, malformed, and unsupported policy versions fail before Coordinator reserve and Ledger mutation.
2. Customer-supplied policy IDs, bytes, TTL, timestamps, and lease values cannot override the trusted resolver.
3. Policy versions are immutable; activation of a newer version does not mutate prior snapshots.
4. A retry after isolate restart loads the exact persisted snapshot, including original timestamps.
5. Same request ID and identical canonical snapshot replay; changed policy version, identity, byte count, deadline, lease, or hash conflicts.
6. Unknown D1 persistence result is reconciled by readback; it is never treated as permission to create a fresh snapshot.
7. D1 snapshot persistence precedes Coordinator reserve; a failure before persistence creates no Coordinator or Ledger side effect.
8. Unknown Coordinator/Ledger outcomes retain an uncertain state and replay the same IDs and snapshot.
9. Grant expiry is bounded by subscription expiry and lease minus safety margin; arithmetic overflow and invalid integers fail closed.
10. Reporting cutoff remains exactly the current compatibility relation and is not interpreted as a release deadline.
11. Clock rollback/jump/invalid-time cases use the persisted snapshot or fail closed; they never recalculate an existing request.
12. Partial quota behavior matches the separately approved allow-partial or atomic-minimum rule.
13. A settled or unresolved prior Grant cannot be silently replaced; Model A permits no same-connection renewal.
14. No timeout, local close, client reconnect, or reserve-before-forward counter is accepted as settlement/release evidence.

## 9. Explicitly unresolved decisions

The following require separate evidence and/or product approval; this document does not select them:

- target, minimum, and maximum requested bytes;
- minimum granted bytes and partial-quota semantics;
- Grant TTL and maximum TTL;
- lease safety margin and pending-reservation deadline;
- reconnect backoff/rate limits;
- unresolved Grant/Session retention and escalation;
- whether a durable clock high-water mark is needed;
- final D1 policy-catalogue and immutable snapshot schema.

## 10. Scope guard

This contract does not authorize numeric policy activation, SQL DDL, migration, live D1/DO creation, public VLESS route wiring, customer traffic, automatic settlement, reservation/slot release, Cloudflare resource creation, secret/binding changes, webhook/scheduler changes, deployment, or PR merge. The PR remains Draft/open/unmerged until separately reviewed and approved.
