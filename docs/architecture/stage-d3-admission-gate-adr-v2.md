# Stage D3 — Admission Gate ADR v2 and Protocol Closure

**Status:** Revised proposal; not approved  
**Parent review:** PR #98, commit `09c04863a744b5997a47e937d93d17909baedfbb`  
**Original proposal:** PR #97  
**Purpose:** Incorporate the gap review into a more precise protocol. This remains design-only and does not authorize implementation.

## 1. Decisions this revision does and does not make

This revision keeps the per-Subscription Admission Gate as the recommended architecture, but does not treat it as approved.

It clarifies six gaps:
1. quota exhaustion and its authoritative source;
2. credential rotation/revocation;
3. Worker terminal-health fan-out;
4. Gate bootstrap and projection recovery;
5. the audited lifecycle-writer conversion plan;
6. which pre-ticket operations are allowed.

It does not choose the behavior of already-active connections, numeric Grant policy, or production rollout.

## 2. Component responsibilities and invariants

| Component | Authoritative responsibility | Explicit non-responsibility |
|---|---|---|
| D1 commerce state | Subscription commercial status, Assignment/Worker/Account association, Credential authorization records, durable lifecycle intents | Atomic cross-DO transaction |
| Admission Gate DO (proposed) | Per-Subscription admission epoch, authorization projection, admission tickets, lifecycle close barrier | Quota accounting, Grant settlement, Worker connection slots |
| Connection Coordinator DO (existing) | Per-Worker connection slot and connection lifecycle | Subscription authorization |
| Quota Ledger DO (existing) | Per-Subscription quota Session/Grant and byte accounting | Current Assignment authorization |
| Lifecycle orchestrator (proposed) | Executes Gate-first transitions and reconciles D1/DO outcomes | Bypassing the Gate or inventing terminal evidence |

Global invariants:
- A customer payload is not forwarded until Gate, Coordinator and positive Grant agree.
- Gate closure blocks new admission only. It does not settle Grant, release quota reservation, close an existing connection or free a Coordinator slot.
- Grant settlement, quota reservation release, Coordinator slot release and Gate closure remain separate transitions.
- Unknown cross-store outcomes remain uncertain and are resolved by exact deterministic replay/readback; elapsed time is not proof.
- Model A (one Grant per connection, no renewal) and Allow partial (any positive Grant may start Relay) remain the approved policy.

## 3. Quota exhaustion protocol

### 3.1 Problem

The audited D1 migration chain includes a usage-stream trigger path that updates Subscription counters and can transition the Subscription to `exhausted`. That writer currently does not call an Admission Gate. A revision column alone cannot serialize quota consumption, because usage counters and remaining quota change independently of ordinary lifecycle metadata.

### 3.2 Required source-of-truth decision

Before implementation, document for every quota-consumption path:
- whether Quota Ledger DO or D1 usage/stream accounting is authoritative for the bytes being consumed;
- when bytes become irrevocably consumed;
- how duplicate and late usage reports are reconciled;
- when D1 Subscription status becomes `exhausted`;
- whether the two accounting paths can temporarily disagree.

Do not assume the DO and D1 counters are synchronously equivalent merely because an outbox projection exists.

### 3.3 Admission rule

A Gate ticket is necessary but not sufficient to authorize a Grant. The final admission must still obtain a positive Grant from the authoritative Quota Ledger. The Ledger's atomic allocation must reject zero remaining quota. Existing `Allow partial` semantics remain unchanged.

Before implementation, prove by race tests that:
- if quota exhaustion linearizes first, a later admission cannot obtain a positive Grant;
- if admission's Grant allocation linearizes first, it is accounted as a valid prior admission and later exhaustion does not retroactively erase it;
- D1 status `exhausted` or a conflicting quota projection causes fail-closed admission, not a bypass;
- duplicate, delayed and out-of-order usage reports cannot reopen quota or create a second Grant.

### 3.4 Lifecycle coordination

Any D1 transition to `exhausted` must be included in the Gate lifecycle protocol. The existing direct status-changing trigger cannot remain an unreviewed bypass.

Preferred design direction, subject to source-of-truth review:
- the quota writer atomically records a durable exhaustion lifecycle intent with its accounting result;
- a trusted orchestrator closes the Subscription Gate and resolves earlier admission tickets;
- D1 applies or confirms the terminal `exhausted` state with exact CAS and intent identity;
- Gate remains closed after verified exhaustion.

If the current trigger performs the terminal status change before the Gate barrier, it must be redesigned. Do not lose or roll back valid usage accounting merely because Gate closure is temporarily unavailable; retain a durable pending intent and fail closed for new admission through the authoritative quota/commerce checks.

This section is intentionally not a final algorithm until the authoritative byte source and exact trigger path are reconciled.

## 4. Credential and endpoint authorization lifecycle

### 4.1 New admissions

The Gate projection/snapshot must bind an authorization revision for the credential and endpoint configuration used by the connection attempt. Assignment generation alone is insufficient if credential revocation/rotation or endpoint routing can change independently.

Credential rotation/revocation that is intended to invalidate future admissions must:
1. persist a durable lifecycle intent;
2. close the Gate against the expected Subscription epoch/revision;
3. resolve earlier pending admission tickets;
4. perform the Credential status change with exact D1 CAS;
5. update the Gate authorization projection and revision;
6. reopen only if the resulting Subscription/Assignment/Credential state is eligible.

Suspension, which currently revokes credentials as part of a D1 batch, must be converted into the same Gate-first orchestration rather than leaving Credential mutation as an independent path.

### 4.2 Existing connections — unresolved product/security choice

This ADR does not assume that credential rotation or revocation terminates an already-admitted Relay. That requires an explicit decision by cause:
- rotation for routine credential replacement;
- security-driven revocation;
- subscription suspension/cancellation;
- Assignment failover;
- quota exhaustion;
- Worker terminal failure.

Until that decision is made, retain the current evidence-based terminal rules. A D1 Credential status change or Gate close is not proof that an active connection ended, a Grant was settled, or a Coordinator slot was released.

## 5. Worker terminal-health fan-out protocol

The current Worker terminal-health trigger directly fails Assignment rows, potentially across multiple Subscriptions. It must not continue to mutate Assignment state before each affected Gate barrier.

Proposed durable workflow:
1. A Worker health transition records a unique lifecycle intent with Worker ID, expected health revision/state and a stable intent ID.
2. The orchestrator snapshots the affected active/provisioning/draining Assignments and Subscription identities/generations for that intent.
3. For each affected Subscription, it closes the Gate using deterministic per-Subscription command IDs and the expected epoch/revision.
4. Each result is persisted as pending, barrier-complete or uncertain. Replays use identical command payloads.
5. Assignment terminal transitions occur only after that Subscription's barrier is verified and the exact Assignment ID/generation/status still matches.
6. Worker terminal status is finalized only when all required affected Subscription transitions are complete, or a separately approved degraded/partial terminal state is recorded.
7. Unknown Gate outcomes remain pending/uncertain; no timeout marks them complete.

Required safeguards:
- One Subscription's unavailable Gate must not cause another Subscription's successful progress to be replayed with changed payload.
- No Assignment is marked failed before its own Gate barrier.
- The workflow must distinguish "Worker is physically unhealthy" from "all commercial/lifecycle state has been safely reconciled". The system must not falsely report the Worker as operational merely because orchestration is pending.
- Existing Relay connections remain subject to the separate active-connection policy.

The exact Worker status state machine and partial-terminal semantics remain to be designed before trigger replacement.

## 6. Gate bootstrap, recovery and projection reconciliation

### 6.1 First creation

A Gate must not initialize from a stale or partial D1 read. Proposed bootstrap:
1. Trusted Worker-side code reads the complete authoritative Subscription, active Assignment, Worker, Account and Credential/endpoint authorization state.
2. It captures the exact monotonic Subscription admission revision and Assignment generation.
3. The Gate's atomic initialize command creates the initial projection only if no projection exists and binds the full canonical payload/hash.
4. If initialization already exists, exact payload replay returns the existing projection; a changed payload is a conflict.
5. The caller re-reads authoritative D1 state and verifies it still matches the initialized projection before proceeding.
6. Missing Assignment, inactive Subscription, unhealthy Worker, ambiguous Credential state or revision mismatch leaves Gate closed.

### 6.2 Recovery

- Never reconstruct Gate epoch from `updated_at`, a cache, a Credential lookup or a Coordinator record.
- A missing/corrupt Gate projection is not automatically reopened.
- Reconciliation uses stable request/intent IDs, exact D1 revision/generation and Gate readback.
- A projection mismatch closes or quarantines admission until reconciled by trusted orchestration.
- Gate epoch is monotonic and must never move backward.
- D1-only leases do not fence stale isolates; Gate/Coordinator/Ledger receivers must validate command identity and the applicable fencing generation.

## 7. Admission sequence and permitted pre-ticket operations

Clarified sequence:
1. Authenticate and read current D1 Subscription, Credential, Assignment, Worker and Account.
2. Persist/load immutable Grant policy/admission snapshot using the activation-revision CAS contract.
3. Ensure Quota Ledger provisioning/reconciliation is complete.
4. Prepare destination socket/bridge without forwarding payload.
5. Gate validates current epoch, Subscription revision, Assignment generation, Worker/Account binding and Credential/endpoint authorization revision; then creates/replays the pending ticket.
6. Run Coordinator reservation and Quota Ledger Session/Grant admission using deterministic command IDs and immutable payload hashes.
7. Read back Coordinator active state and positive Grant.
8. Complete/read back Gate ticket.
9. Only then start Relay and forward payload.

### 7.1 Pre-ticket side-effect classification

Allowed before Gate ticket, if idempotent and independently safe:
- read-only authentication and D1 validation;
- immutable policy/admission snapshot persistence;
- Quota Ledger provisioning/reconciliation that creates no connection Session and no Grant;
- bounded destination socket preparation with no customer payload.

Not allowed before a positive Gate ticket:
- Coordinator slot reservation;
- Quota Session creation;
- Grant issuance/reservation;
- Relay start or customer payload forwarding.

If socket preparation succeeds but Gate rejects, close the prepared socket. If its close outcome is unknown, it is a transport resource uncertainty; it must not be treated as an admitted connection or used to release any unrelated Grant/Coordinator state.

This explicitly distinguishes harmless/idempotent Ledger provisioning (already used by PR #73) from connection-specific quota side effects.

## 8. Lifecycle writer conversion matrix

The following is the currently audited minimum set, not a claim that every possible external writer has been exhaustively discovered.

| Existing path | Required Gate/lifecycle treatment | Required proof |
|---|---|---|
| `subscription-operator-transitions.ts` suspension | Gate close/barrier before Assignment/Credential/Lease/Subscription mutation | Suspend-vs-admission race; exact D1 CAS |
| `worker-failover.ts` | Gate close old authorization; CAS source Assignment and Subscription; verify new Assignment before Gate projection update/reopen | Failover-vs-suspend and stale-generation races |
| Worker terminal-health trigger in `0001_initial_schema.sql` | Replace direct Assignment terminalization with durable intent; orchestrate each affected Subscription Gate | Multi-Subscription fan-out and partial failure |
| Usage stream / quota exhaustion triggers in quota migrations | Durable exhaustion intent and authoritative quota admission check; remove uncoordinated terminal status writer | Exhaustion-vs-admission race and duplicate/late usage |
| `active-credential-issuance.ts` rotation | Credential authorization revision and Gate lifecycle for future admissions | Rotation-vs-admission race; explicit active-connection policy |
| Credential revocation in suspension/operator paths | Covered by the suspension Gate barrier | Revocation-vs-admission race |
| Endpoint/service routing changes | Increment authorization revision and update Gate projection through trusted lifecycle command | Stale endpoint/snapshot rejection |
| Commerce provisioning intake | Initial pending Subscription remains ineligible; Gate bootstrap only after verified active Assignment/Credential state | No admission from pending provisioning |
| Quota Ledger outbox projection/scheduler | Projection only; never treat D1 Lease status as Grant settlement or Gate closure | Replay, uncertain and projection-lag tests |
| Worker infrastructure reconciliation | Keep infrastructure metadata separate from Worker terminal health; no implicit Gate reopen | Infrastructure-state-vs-health tests |

Every additional writer discovered during implementation must be added before it is allowed to mutate an authorization-relevant field. Trigger and scheduled-job inventories must be checked against the exact migration and Worker entrypoint baseline for each implementation PR.

## 9. Revised decisions requested

| ID | Decision | Recommendation | Still needs explicit approval? |
|---|---|---|---|
| G1 | Admission authority | Per-Subscription Admission Gate DO, separate from Coordinator and Ledger | Yes |
| G2 | Authorization revision | Explicit monotonic Subscription admission revision plus separate Assignment generation and Credential/endpoint authorization revision | Yes |
| G3 | Admission order | Snapshot → Ledger provisioning → payload-free socket prep → Gate ticket → Coordinator/Grant → Gate complete → Relay | Yes |
| G4 | Lifecycle order | Gate close/barrier → D1 exact CAS → readback → remain closed or verified reopen; includes suspension, failover, exhaustion and credential changes | Yes |
| G5 | Worker terminal health | Durable intent/fan-out; per-Subscription barriers before Assignment terminalization | Yes |
| G6 | Existing connections | Separate policy by lifecycle cause; no implied closure or settlement | Yes; product/security choice required |
| G7 | Internal RPC | Trusted Worker-side callers, per-command authorization, deterministic payload-hashed commands, DO-side fencing | Yes |

## 10. Separate numeric Grant policy remains open

This ADR does not choose:
- requested/min/max Grant bytes;
- Grant TTL;
- lease safety margin;
- pending admission deadline;
- trusted clock/high-water and skew policy;
- reconnect backoff/rate limits;
- unresolved Grant retention, escalation or operator writeoff.

Existing `Allow partial` and Model A decisions remain unchanged. No minimum Grant size is introduced.

## 11. Implementation gates

No Gate runtime, DDL, migration or binding work should begin until:
1. G1–G7 are explicitly decided;
2. quota exhaustion source-of-truth and linearization are resolved;
3. Worker terminal-health fan-out and partial-state semantics are specified;
4. Gate bootstrap/recovery contract is approved;
5. all audited lifecycle writers have an implementation/test owner and no known bypass remains;
6. existing-connection behavior is decided for each relevant lifecycle cause.

After those approvals, proceed in isolated stages: pure Gate model; deterministic command and concurrency tests; policy/snapshot persistence; Gate DO; lifecycle orchestration; admission integration; then separately approved route/runtime and live testing.

## 12. Safety boundary

This is a revised proposal only. It does not approve the Gate architecture or any of G1–G7. It adds no runtime code, SQL/DDL, migration, Durable Object, binding, secret, route, webhook, scheduler, Cloudflare resource, deployment or production activation. Keep all PRs Draft/open/unmerged.
