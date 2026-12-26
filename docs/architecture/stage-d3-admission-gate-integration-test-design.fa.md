# VIRAN — Stage D3 Admission Gate integration-test design (documentation only)

**Status:** Proposed test contract; no Gate implementation exists in this change.
**Architecture baseline:** Approved decisions G1–G7 (2026-12-26), Relay Grant Model A, and Allow-partial semantics.
**Parent work:** PR107 implementation roadmap; PR108 Stage 0 lifecycle-writer inventory.
**Safety:** This document defines test obligations only. It does not authorize runtime code, SQL/DDL, migrations, bindings, secrets, routes, schedulers, Cloudflare resources, deployment, production activation, or PR merge.

## 1. Purpose and test boundary

The Admission Gate must be tested as a separate per-Subscription serialization boundary. It must not absorb the authority of D1, Connection Coordinator, or Quota Ledger:

- D1 remains the commercial/lifecycle projection and guarded mutation boundary.
- Admission Gate serializes new admission tickets against authorization-relevant lifecycle changes.
- Connection Coordinator owns Worker connection-slot lifecycle.
- Quota Ledger owns Subscription Session/Grant and quota reservation/settlement.
- A D1 `quota_leases` row is a projection, not independent proof of Grant settlement.
- Worker/Assignment capacity reservations are not Coordinator connection slots.

Tests must distinguish a known rejection from an unknown command outcome. Unknown outcomes remain blocking until deterministic readback/replay resolves them; a timeout must never be treated as proof of success, failure, closure, settlement, or release.

## 2. Test layers and evidence requirements

| Layer | Required coverage | What it cannot prove alone |
|---|---|---|
| Pure policy/unit tests | Revision comparison, ticket state transitions, command authorization matrix, payload validation | Durable serialization, eviction recovery, cross-DO recovery |
| Gate SQLite-backed DO tests | Atomic ticket/close ordering, command replay, fencing, durable state after eviction/restart | D1+Coordinator+Ledger end-to-end ordering |
| Coordinator and Ledger DO tests | Existing slot/Grant authority and evidence rules remain intact | Gate authorization or Gate-first lifecycle |
| D1 migration/schema tests | Guarded lifecycle writes, revision storage constraints, final schema | Atomicity with any DO |
| Integration orchestration tests | G3/G4/G5 sequencing, unknown outcomes, authoritative readback and replay across components | Live Cloudflare production behavior |
| Deployment/configuration checks | Required bindings/classes are present in test configuration; deployment remains blocked | Production resources or live service activation |

The initial integration suite must run against isolated local D1 and SQLite-backed Durable Object test harnesses. It must not require or contact a live Cloudflare account, production D1 database, or unrelated project resource.

## 3. G3 — new admission ordering tests

Each scenario must assert both the call order and the durable state after completion.

| ID | Scenario | Required assertion |
|---|---|---|
| G3-01 | Normal admission | Authenticate/read D1 → load immutable policy snapshot → ensure Ledger provisioning/reconciliation → prepare socket without payload → obtain Gate ticket → Coordinator reservation → Ledger Session/Grant → authoritative readback → complete Gate ticket → start Relay. |
| G3-02 | Socket preparation failure | No payload is forwarded; no Coordinator reservation or Grant is created; Gate ticket is not fabricated. |
| G3-03 | Gate rejects stale revision | No Coordinator reservation, Session, or Grant is created; Relay never starts. |
| G3-04 | Gate ticket outcome unknown | No downstream Coordinator/Ledger effect is initiated until deterministic ticket readback/replay resolves the outcome. |
| G3-05 | Coordinator reservation outcome unknown | Retry uses the same command identity and payload; no second slot is created; Relay remains stopped until authoritative readback. |
| G3-06 | Ledger Session/Grant outcome unknown | Retry uses the same identity and payload; no duplicate Grant; Relay remains stopped until positive authoritative readback. |
| G3-07 | Coordinator readback negative or uncertain | Relay does not start. Do not infer slot release without the Coordinator's own valid terminal evidence. |
| G3-08 | Grant readback absent, zero, expired, or uncertain | Relay does not start. A positive partial Grant is allowed under the approved Allow-partial rule. |
| G3-09 | Gate completion outcome unknown | Relay does not start until Gate ticket completion is authoritatively confirmed. |
| G3-10 | Policy changes after attempt snapshot | Retry reuses the exact persisted immutable snapshot, identifiers, times and payload hash; it must not silently load a newer policy mid-attempt. |
| G3-11 | Duplicate admission command | Same command identity and same payload returns the same logical outcome without creating a second slot, Session, or Grant. |
| G3-12 | Same command identity, different payload | Reject and audit the conflict; do not mutate any reservation or authorization state. |

Model A remains one Grant per connection; tests must not invent in-connection Grant renewal. Allow-partial means a positive remaining quota may produce a smaller positive Grant capped by requestedBytes; no unapproved minimum threshold may be added. Numeric requestedBytes, TTL, reporting deadline, and retention policies remain unresolved and must be injected as test policy fixtures rather than declared product defaults.

## 4. G2/G4 — revision fencing and lifecycle barrier tests

| ID | Scenario | Required assertion |
|---|---|---|
| G4-01 | Lifecycle close with no outstanding ticket | Gate closes new admission; guarded D1 mutation occurs only after Gate closure is confirmed. |
| G4-02 | Close races with ticket issuance | Gate serialization produces one unambiguous order: ticket is either admitted before close and tracked for resolution, or rejected after close. No ticket may be silently lost. |
| G4-03 | Close with an outstanding ticket | Barrier waits for the ticket's known terminal resolution; D1 lifecycle mutation is not applied early. |
| G4-04 | Ticket resolution unknown | Barrier remains pending/closed; no timeout-based success or D1 mutation. |
| G4-05 | D1 mutation outcome unknown | Read back exact row/revision/current-state predicate before retry; deterministic replay must not apply a second logical transition. |
| G4-06 | Stale admission revision | Ticket bound to revision N cannot authorize after authorization-relevant state advances to N+1. |
| G4-07 | Non-authorization telemetry update | Does not increment subscriptionAdmissionRevision or invalidate an otherwise valid ticket. |
| G4-08 | Assignment/Worker/Account binding change | Increments the authorization revision and fences tickets bound to the prior binding. |
| G4-09 | Credential or endpoint authorization change | Increments the revision and prevents a new admission using stale authorization. |
| G4-10 | Duplicate lifecycle command | Same command ID/payload is idempotent; same ID with different payload is rejected. |
| G4-11 | Stale lifecycle command | Older fencing token cannot reopen the Gate, mutate D1, or override a newer lifecycle intent. |
| G4-12 | Gate close followed by process/DO eviction | Persisted closed state, pending tickets and command identities survive eviction/restart and can be reconciled. |

Only authorization-relevant changes increment `subscriptionAdmissionRevision`. Ordinary byte counters, telemetry, and reporting updates must not increment it merely because they touch the Subscription row.

## 5. G5 — Worker terminal-health fan-out tests

A Worker health transition can affect multiple Subscriptions. The test harness must seed more than one affected Subscription and deliberately fail at each boundary.

| ID | Scenario | Required assertion |
|---|---|---|
| G5-01 | Worker terminal intent created | Durable intent records stable Worker identity/generation and deterministic fan-out work. |
| G5-02 | Multiple affected Subscriptions | Each Subscription receives its own Gate close/barrier; no Assignment terminal transition occurs ahead of its own barrier. |
| G5-03 | One Gate close fails definitively | That Subscription remains blocked; unrelated completed Subscriptions retain their independently recorded progress. |
| G5-04 | One Gate close outcome unknown | Worker orchestration remains incomplete; unknown is not treated as closed. |
| G5-05 | Partial fan-out then worker restart | Completed items are not repeated as new logical commands; unfinished items resume from durable progress. |
| G5-06 | Ticket drain incomplete | Assignment remains non-terminal for that Subscription until all prior tickets are resolved. |
| G5-07 | All per-Subscription barriers confirmed | Only then may the exact guarded Assignment terminal transition proceed for each Subscription. |
| G5-08 | Worker health changes again during fan-out | Generation/fencing prevents an older intent from overwriting a newer health state or lifecycle decision. |
| G5-09 | Duplicate health event | Same event identity is idempotent and does not duplicate fan-out or capacity release. |
| G5-10 | Capacity release trigger executes | Worker capacity accounting changes only through its established D1 rules; test separately proves no Coordinator slot or Grant was implicitly released. |

The physical Worker health value and the orchestration/fan-out completion state are separate facts. A Worker may be unhealthy while its per-Subscription lifecycle barriers are still pending.

## 6. G6 — existing connection and resource-authority invariants

These are negative assertions and must be present in every relevant lifecycle integration suite:

1. Closing Admission Gate blocks only new admissions.
2. Gate closure alone does not settle a Grant.
3. Gate closure alone does not release a Quota Ledger reservation.
4. Gate closure alone does not close or release a Coordinator connection slot.
5. Revoking a D1 `quota_leases` projection is not proof of authoritative Grant settlement.
6. Assignment capacity release is not proof of Coordinator slot release.
7. A WebSocket close event, local Relay stop, successful local send, or buffered-byte count is not by itself end-to-end delivery evidence.
8. Grant settlement and Coordinator slot release each require their own valid terminal evidence and independently recoverable command lifecycle.

Existing-connection behavior must be tested by lifecycle cause (suspension, cancellation, expiry, quota exhaustion, Credential revocation, Worker failure and failover) only after the product behavior for that cause is explicitly specified. Until then, tests must not silently choose a universal disconnect, grace-period, or continuation policy.

## 7. G7 — internal RPC security and replay tests

Every Gate, Coordinator and Quota Ledger internal command family must have an explicit operation authorization matrix. Tests must cover:

- missing caller service identity;
- invalid, expired, or untrusted caller identity;
- authenticated caller lacking permission for the specific operation;
- public/customer/Telegram context attempting direct internal RPC or resource release;
- missing or malformed command ID;
- invalid payload shape, size, enum, identifier relationship or state transition;
- same command ID with identical payload (safe replay);
- same command ID with different payload (reject conflict);
- replay of an older command after a newer fencing token;
- cross-Subscription or cross-Worker identifier substitution;
- authentication/authorization/validation failure leaves durable state unchanged (fail closed);
- audit records contain operation/result/correlation metadata but no secrets, credential contents, UUID values or raw tokens.

The tests must not merely verify that an endpoint is private by convention; they must exercise the actual service identity and operation authorization boundary.

## 8. Cross-component unknown-outcome recovery matrix

Inject a lost response after the receiver may have committed, at each transition below:

| Boundary | Recovery authority | Forbidden shortcut |
|---|---|---|
| Gate ticket issue/close/complete | Admission Gate durable command record and readback | Treat timeout as rejection or success |
| Coordinator reserve/activate/close/abort | Coordinator durable command/slot state and required terminal evidence | Release slot because caller timed out |
| Ledger Session/Grant/settlement | Quota Ledger durable Grant/session/report state and evidence | Settle or release from D1 projection alone |
| D1 lifecycle mutation | Exact D1 row, state predicate and revision readback | Assume a thrown request means rollback |
| Worker fan-out item | Durable Worker intent plus per-Subscription progress and Gate readback | Mark entire Worker transition complete after partial fan-out |
| Outbox notification | Existing outbox claim/ack protocol | Treat notification delivery as lifecycle completion |

For each row, test process restart between send and readback, duplicate replay, delayed old response, and newer command fencing. The final state must be derivable from authoritative component state, not from caller memory.

## 9. Lifecycle-cause coverage matrix

The following transitions require separate integration scenarios and explicit expected existing-connection behavior:

| Cause | New admissions | Existing connections | Required Gate/revision coordination |
|---|---|---|---|
| Operator suspension | Block after Gate barrier | Explicit policy still required | G4 |
| Cancellation | Block after Gate barrier | Explicit policy still required | G4 |
| Time expiry | Block after Gate barrier | Explicit policy still required | G4 |
| Quota exhaustion | Block new admissions without breaking accounting | Explicit policy still required | G2/G4 plus accounting handoff |
| Credential rotation/revocation | Fence stale credential/revision | Existing connection treatment separate | G2/G4/G6 |
| Worker terminal health | Block each affected Subscription after its own barrier | Explicit Worker-failure policy still required | G5/G6 |
| Failover/reassignment | Old binding cannot authorize new admission; new binding only after guarded activation | Existing source connection treatment separate | G2/G4/G5/G6 |
| Reactivation | No admission until new ready binding and revision are established | No implicit restoration of old connections | G2/G4 |

This matrix does not select the missing policies. It prevents implementation from accidentally treating different causes as equivalent.

## 10. Required suite exit criteria

The Admission Gate integration work is not ready for activation until all of the following are true:

- Every G3 ordering case passes with explicit proof that Relay payload forwarding cannot begin early.
- Every G2/G4 stale revision, close/drain, D1 readback and replay case passes.
- G5 multi-Subscription fan-out survives partial progress, restart and uncertain Gate outcomes.
- G6 negative authority assertions prove that Gate closure cannot settle/release other components' resources.
- G7 authentication, per-operation authorization, payload binding, replay and fencing tests pass for every internal command family.
- Cross-component lost-response tests converge by deterministic authoritative readback/replay.
- Lifecycle-cause tests remain blocked wherever the expected existing-connection policy has not been explicitly decided; no guessed default is permitted.
- Numeric Grant policy remains explicitly unresolved until separately approved.
- Test runs use isolated local state and include an assertion that production deployment remains blocked.

Passing unit tests, Memory fakes, or isolated DO tests alone is insufficient to claim end-to-end Gate correctness.

## 11. Open dependencies and non-goals

Open dependencies carried forward from Stage 0:

- exact SQLite catalog manifest and comparison;
- definitive Worker health status writer/caller;
- final Subscription activation caller;
- cancellation, expiry and reactivation production paths;
- accounting-to-Gate handoff for quota exhaustion;
- cause-specific existing-connection behavior;
- numeric Grant request/TTL/reporting/retention policy;
- exact service identity model and operation matrix for G7.

This document does not resolve those items and does not change G1–G7. It is a test-design checklist to be refined against the actual implementation when that implementation is separately authorized.
