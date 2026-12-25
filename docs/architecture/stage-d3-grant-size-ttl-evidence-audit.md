# Stage D3 — Grant Size and TTL Evidence Audit

## Status and scope

This is a documentation-only audit based on the current Worker-native Relay, Quota Ledger, Connection Coordinator, and bridge contracts at the parent revision. It does not choose numeric values for requested bytes, Grant TTL, lease safety margin, or pending deadline.

Approved behavior:
- Model A: one Grant per connection; no in-connection renewal.
- Allow partial: the Ledger may issue `min(requestedBytes, availableQuotaBytes)`; Relay may start for any positive Grant. No minimum granted-byte threshold is required.
- Upload and download share the same Grant byte budget.

No runtime, SQL, migration, binding, secret, route, webhook, scheduler, Cloudflare resource, deployment, or production activation change is included.

## 1. What current code actually establishes

### Grant bytes

The Ledger validates a positive safe-integer `requestedBytes`, calculates available quota as:

`limitBytes - consumedBytes - reservedBytes`

and issues:

`grantedBytes = min(requestedBytes, availableQuotaBytes)`

when the available amount is positive. It rejects a new Grant while the Session has an unresolved prior Grant. The Relay admission readback accepts only a positive safe-integer Grant no larger than the requested amount and binds the Relay byte limit to the actual `grantedBytes`.

The Relay byte budget is shared by upload and download. A connection therefore has one aggregate byte ceiling, not a separate allowance in each direction.

### Existing bridge limits are not Grant policy

The current bridge defaults are:
- maximum individual WebSocket message: 64 KiB;
- WebSocket-to-TCP queued data: 1 MiB and 64 chunks;
- TCP-to-WebSocket `bufferedAmount` ceiling: 1 MiB.

These are transport memory/backpressure bounds. They are not subscription quota limits, Grant targets, throughput measurements, connection-duration targets, or evidence that a 1 MiB Grant is appropriate. The existing bridge contract explicitly describes them as prototype values not yet validated by Cloudflare benchmarks or customer-network measurements.

Do not derive `requestedBytes` or `grantTtlMs` from these constants, VLESS frame sizes, queue sizes, or `bufferedAmount`.

### Grant time bounds

The current admission request requires:
- issue time equal to the admission request's `nowMs`;
- expiry strictly after issue time;
- reporting cutoff exactly expiry + 600,000 ms;
- Grant expiry no later than Subscription expiry;
- Grant expiry no later than Coordinator lease expiry.

The Relay admission readback rechecks that the Grant is not expired and does not exceed the active Coordinator lease. The prepared bridge checks the Grant's expiry when it is started and during Relay operation.

The 600,000 ms interval is a reporting grace/cutoff compatibility rule. It is not Grant TTL, a reservation-release deadline, unresolved-record retention, or permission to write off usage.

## 2. Grant size: constraints and trade-offs

A future policy's `requestedBytes` is the desired reservation ceiling for one connection attempt. It must remain distinct from the customer's total subscription quota and from transport buffering.

- A smaller target reduces the maximum quota reservation associated with a single connection, but may end the connection sooner and require another connection attempt.
- A larger target can reduce reconnect frequency, but reserves more of the subscription quota while the Grant remains unresolved.
- Under Allow partial, a nearly exhausted subscription can still receive a small positive Grant. Relay may start with that exact smaller ceiling; it must not silently inflate it to the policy target.
- The Ledger, not a pre-read in Worker code, is authoritative for remaining quota. Any pre-read used for display or planning can become stale before issuance.
- Because Model A has no same-connection renewal, the Grant target is also the maximum aggregate upload-plus-download bytes for that connection.
- An unresolved Grant blocks a replacement Grant for that Session. An uncertain terminal outcome can therefore hold reservation and prevent further use until authoritative reconciliation.

### Evidence needed before selecting a target

The repository currently does not establish a production workload distribution from which a safe target can be calculated. Before selecting numeric values, collect or define:
1. representative connection duration and reconnect frequency for the intended clients/networks;
2. aggregate upload-plus-download consumption per connection, including percentile distribution rather than only averages;
3. expected throughput and burst behavior under realistic Cloudflare Worker and client-network conditions;
4. acceptable maximum quota reservation tied up by one unresolved connection;
5. the operational impact of small partial Grants near subscription exhaustion;
6. an explicit policy for how unresolved Grants are investigated and escalated (without automatic timeout settlement or release).

Until this evidence exists, keep target/min/max bytes unset in the active runtime policy. Do not select a value merely because it matches a buffer constant or looks convenient.

## 3. Grant TTL: constraints and trade-offs

TTL is a maximum wall-clock lifetime for one Grant, not a byte quota. The current model expires a Grant independently of whether its byte budget was consumed.

A future TTL must satisfy all of the following:
- `expiresAtMs > issuedAtMs`;
- `expiresAtMs <= subscription.expiresAtMs`;
- `expiresAtMs <= coordinatorLeaseExpiresAtMs - leaseSafetyMarginMs`;
- all values are safe integer epoch milliseconds and arithmetic cannot overflow;
- retries replay the exact persisted original timestamps rather than sampling a new clock;
- the bridge, admission, Ledger, and terminal path must use an explicit, testable time contract.

The current admission validator only enforces Grant expiry no later than Coordinator lease expiry; it does not yet enforce a positive approved safety margin. The margin described in the policy snapshot contract is therefore a required future invariant, not an implemented guarantee.

A short TTL limits the time a connection can remain active but can interrupt legitimate long sessions and increase reconnect attempts. A long TTL can improve session continuity but extends the interval in which a Grant may remain open or uncertain. Neither trade-off can be quantified from the current repository's test fixtures.

Do not treat the Connection Coordinator lease as the Grant TTL. They are separate deadlines with different responsibilities. Do not use the 600,000 ms reporting grace as a TTL or as a release policy.

## 4. Time and terminal-state dependency

The current system does not yet have one end-to-end authoritative clock snapshot:
- Admission accepts an injected/request timestamp.
- The Quota Ledger validates and persists issue/expiry/reporting timestamps.
- Relay bridge code uses runtime wall-clock time for expiry checks.
- Terminal orchestration has its own clock input.
- The durable policy snapshot catalogue described in the prior contract has not been implemented.

Before numeric TTL activation, define one trusted Worker-side issue-time capture, persist the immutable policy/timestamp snapshot before Coordinator reservation, and ensure retries load that exact snapshot. Runtime expiry checks may read current time, but must not mutate the original issue/expiry values.

Clock rollback, forward jumps, invalid time, isolate restart, and unknown persistence outcomes need deterministic tests. A high-water mark should not be added by assumption; first establish whether Cloudflare Worker/DO clock behavior and the required safety properties justify it.

The separate terminal-evidence audit remains controlling: local WebSocket close, `bufferedAmount`, pump completion, and reserve-before-forward counters do not prove delivered bytes or authorize settlement/release. Grant expiry alone must not settle quota or free the Coordinator slot.

## 5. Recommended implementation order

1. Keep the approved partial-Grant behavior and current fail-closed terminal policy unchanged.
2. Define the evidence/measurement plan for selecting requested-byte target and TTL; do not activate numeric values yet.
3. Implement and test the durable immutable policy catalogue and per-attempt snapshot contract before any public Relay route can supply admission values.
4. Add an explicit lease-safety-margin invariant and a single trusted timestamp authority to the admission path.
5. Add restart/retry, deadline-boundary, clock-anomaly, partial-grant, and unresolved-reservation tests.
6. Only after operational evidence and separate product approval, publish a numeric policy version.

## 6. Explicitly not approved or authorized

This audit does not approve:
- any numeric requested-byte target, minimum, or maximum;
- any numeric Grant TTL or maximum TTL;
- any numeric lease safety margin or pending reservation deadline;
- automatic Grant settlement, quota reservation release, or Coordinator slot release on timeout/expiry;
- reconnect backoff or rate limits;
- unresolved Grant retention/write-off policy;
- D1 schema or migration;
- public VLESS route wiring, customer traffic, production bindings, Cloudflare resources, secrets, deployment, or PR merge.

The PR must remain Draft/open/unmerged.
