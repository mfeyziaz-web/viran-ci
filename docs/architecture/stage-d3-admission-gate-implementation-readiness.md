# Stage D3 — Admission Gate Implementation Readiness Audit

**Code baseline:** `d101ede42733f80450b720a03635a2d57ae08795` (PR #94 head)  
**Design baseline:** PR #92 Admission Gate protocol and PR #95 lifecycle race test plan  
**Scope:** source-backed readiness audit and implementation sequencing only

> This document does not select the Gate architecture as final, authorize runtime/SQL/migration changes, choose unresolved product policies, or permit Cloudflare resources or production activation.

## 1. Executive conclusion

The repository has working building blocks for a per-Worker Connection Coordinator and per-Subscription Quota Ledger, plus an admission saga that composes them. It does **not** yet contain the proposed per-Subscription Admission Gate or the durable D1 policy/admission snapshot store.

The current admission path therefore cannot claim serialized authorization against concurrent subscription suspension, revocation, Assignment replacement, or Worker terminal-health transitions. PR #92 describes a candidate protocol; PR #95 describes race tests. Neither adds the missing runtime.

**Readiness: design and source audit only. Runtime Gate integration is blocked.**

## 2. Source-backed implementation inventory

| Concern | Current source evidence | Current capability | Gap against Gate protocol |
|---|---|---|---|
| Per-Worker connection coordination | `src/providers/worker-native/connection-coordinator-do.ts`, `connection-coordinator-model.ts` | Durable SQLite records, deterministic command receipts, reserve/activate/close/revoke/uncertain operations, per-Worker occupied slot count | Does not serialize Subscription lifecycle or validate current D1 Subscription revision/Assignment generation |
| Per-Subscription quota ledger | `src/providers/worker-native/quota-ledger-do.ts`, `quota-ledger-model.ts` | Durable quota state, Session/Grant admission, partial Grant allocation, settlement/uncertainty and Outbox | Enforces its own quota/session state; does not consult an Admission Gate or authoritative current D1 Assignment generation |
| Cross-DO admission saga | `src/providers/worker-native/connection-admission-saga.ts` | Coordinator reserve → Ledger Session/Grant → Coordinator activation, deterministic command IDs and identity readbacks | No Gate ticket, no persisted Gate epoch, no lifecycle barrier |
| Relay start barrier | `src/providers/worker-native/relay-admission-orchestrator.ts` | Re-reads active Coordinator and positive open Grant before starting prepared Relay | No Gate ticket readback; Grant policy values still arrive as trusted caller inputs |
| Request preparation | `src/services/prepare-and-admit-vless-relay.ts` | Authenticated identity check, Quota Ledger provisioning, policy-checked TCP socket preparation, then admission/start | No Gate; opens TCP destination before Coordinator/Quota admission; ordering relative to a future Gate ticket must be explicitly designed |
| Runtime composition | `src/services/internal-relay-runtime.ts` | Resolves Coordinator by Worker ID and Ledger by canonical `subscription:<id>`; ensures Ledger provisioning | No Gate namespace, Gate adapter, snapshot loader or policy resolver |
| Worker entry and bindings | `src/index.ts`, `wrangler.jsonc` | Exports/binds Quota Ledger, Provisioner Replay and Connection Coordinator classes in test environment | No Admission Gate export/class/binding/migration; no public VLESS route currently wired |
| Durable Grant policy/snapshot | Migrations through `0054_commerce_credential_issuance_intents.sql` and source tree at baseline | Existing credential issuance intent persistence is separate | No `relay_grant_policy_versions`, activation pointer, or `relay_grant_admission_snapshots` schema/store |
| Subscription suspension | `src/services/subscription-operator-transitions.ts` | D1 batch revokes Assignments, quota lease projections, Credentials and Subscription | No Gate close/barrier; D1 batch is not an atomic transaction with either DO |
| Worker failover | `src/services/worker-failover.ts` | Creates and activates replacement Assignment and updates capacity accounting | Final activation batch lacks exact Subscription active/revision and source Assignment status/generation CAS; no Gate transition |
| Worker terminal health | `migrations/0001_initial_schema.sql` | Trigger directly marks relevant Assignments failed on terminal Worker health | Can bypass any future service-only Gate unless trigger/lifecycle design is revised first |
| Quota projection | `src/services/quota-ledger-outbox-projection.ts` | Projects Ledger events into D1 quota lease/inbox state with identity/hash/claim checks | D1 projection is not Gate authorization, Grant settlement evidence, or Coordinator close evidence |

## 3. Verified blockers

### B1 — Gate runtime does not exist

At the baseline source tree:
- `src/index.ts` exports `QuotaLedgerDO`, `ProvisionerReplayDO`, and `ConnectionCoordinatorDO`; no Admission Gate class is exported.
- `wrangler.jsonc` test bindings and SQLite class migrations include those existing classes, not an Admission Gate.
- No `admission-gate-do.ts`, Gate model, Gate adapter, or Gate-specific test suite exists in the source tree.

**Consequence:** no code can currently establish the PR #92 `beginAdmission` linearization point or lifecycle closing barrier.

### B2 — Admission saga bypasses Gate

`admitConnection` in `connection-admission-saga.ts` currently:
1. validates the caller-supplied admission request;
2. reserves the per-Worker Coordinator;
3. reads back Coordinator identity/state;
4. reads Quota Ledger state and admits the Session/first Grant;
5. reads back quota state;
6. activates Coordinator and verifies final state.

Command IDs are deterministic from request ID and action, and payload hashes bind the request. This is useful replay protection, but it does not prove current commercial authorization. The saga has no Gate ticket or admission epoch input/output.

**Consequence:** same-request idempotency is not a substitute for serializing admission against suspend/failover.

### B3 — No durable D1 policy or admission snapshot store

The baseline migrations include credential issuance intent persistence, but no Grant policy catalogue, active-policy pointer, or immutable admission snapshot tables described in PR #88.

The current `AdmissionSagaRequest` carries requested bytes, timestamps, IDs and fencing token from its caller. The validation checks structural/timing coherence; it does not load an immutable server-side policy snapshot.

**Consequence:** retry stability and policy authority are not yet implemented at the D1 boundary. Do not invent Grant size, TTL, safety margin, pending deadline, reconnect limits, or retention values.

### B4 — Lifecycle writers bypass any Gate

- `suspendSubscription` performs D1 updates directly; it does not close a Gate or wait for tickets.
- `requestWorkerFailover` reads source state and later executes a batch that can activate a target Assignment without a final exact Subscription/source-Assignment CAS.
- `trg_worker_terminal_health_fails_assignments` directly changes Assignment status on Worker terminal health.

**Consequence:** implementing only an Admission Gate without routing every effective lifecycle writer through a compatible protocol would leave bypasses and race windows.

### B5 — Existing connection policy is not settled

The Gate protocol intentionally blocks new admissions but does not close already-admitted connections. Existing failover, suspension, credential revoke, quota exhaustion and terminal-health behavior must not be inferred from Gate closure.

**Consequence:** lifecycle Gate closure cannot trigger Grant settlement, Coordinator close, slot release, or reservation release. Those require the existing independent terminal evidence contracts and a separately approved product policy.

### B6 — Request preparation ordering needs a deliberate contract

`prepareAndAdmitVlessRelay` currently provisions/validates the Ledger, opens the destination TCP socket, prepares the bridge, and only then calls the Coordinator/Quota admission orchestrator.

A future Gate ticket could be acquired before or after socket preparation, but each ordering has different consequences for:
- holding a pending ticket while destination setup runs;
- preventing stale authorization during destination setup;
- safe abort conditions when socket opening fails;
- lifecycle barrier duration and uncertain outcomes.

**Consequence:** specify and test this ordering before wiring Gate. Do not silently rearrange the current path as part of a mechanical integration.

## 4. Recommended implementation sequence (not authorized by this audit)

| Slice | Deliverable | Required exit evidence | Must remain blocked until |
|---|---|---|---|
| G0 | Resolve architecture/product decisions | Signed decision record for Gate authority, epochs/revisions, existing-connection behavior, request preparation order and RPC trust boundary | User approval of decisions |
| G1 | Pure Gate state model and canonical command contracts | State invariants, idempotent command receipts, exact replay/conflict tests, epoch/generation fencing | G0 complete |
| G2 | D1 policy catalogue and immutable snapshot persistence | CAS activation, immutable published policy, canonical hash, unknown-write readback, concurrent recovery tests | Numeric policy values separately approved; schema review |
| G3 | Admission Gate DO and test binding | SQLite-backed atomic `beginAdmission`/transition/barrier/finish commands; lost-response and concurrent-isolate tests | G1 and G2 reviewed; new DO migration explicitly approved |
| G4 | Lifecycle orchestration | Suspend, failover, Worker terminal health and every other lifecycle writer use one fenced protocol; no trigger bypass | Full mutation-writer inventory and R01–R14 test plan mapped to executable tests |
| G5 | Admission integration | Snapshot → Gate ticket → Coordinator/Ledger deterministic commands → readbacks → Gate complete → Relay start, with safe abort/uncertain handling | G3/G4 green; exact sequencing decision |
| G6 | Reconciliation and operational controls | Evidence-based recovery, bounded operator visibility/escalation, no timeout-based release | Uncertain-state operational policy approved |
| G7 | Runtime route and edge validation | Authenticated route integration, bounded VLESS parsing/payload handling, real runtime behavior evidence | Separate explicit approval for route/runtime and later deployment scope |

This sequence is a recommendation for review, not a commitment to implement all slices in one change.

## 5. Minimum cross-cutting invariants

1. A successful Gate ticket binds one exact Subscription admission epoch, commercial revision, Assignment ID/generation, Worker and Account.
2. Every effective lifecycle transition closes admission first and waits for all earlier tickets to resolve; unknown outcomes remain uncertain.
3. D1 lifecycle commit uses exact expected source status/revision/generation predicates; zero changed rows is not success.
4. Every DO command uses a stable deterministic ID and immutable payload hash; the DO itself enforces exact replay.
5. No Relay payload is forwarded before Gate ticket, Coordinator and positive Grant are all authoritatively read back.
6. Gate closure does not settle a Grant, release quota reservation, or close/release a Coordinator slot.
7. No elapsed timeout alone aborts an uncertain ticket or releases any resource.
8. Trigger-driven and scheduled lifecycle changes cannot bypass the same authorization barrier.
9. Existing Model A (one Grant per connection) and Allow partial semantics remain unchanged.
10. No numeric Grant policy or retention/escalation policy is inferred from transport queue limits or reporting grace.

## 6. Required test mapping before implementation

| Test family | Existing baseline coverage | Additional Gate-specific evidence needed |
|---|---|---|
| Coordinator commands/replay | Pure model and DO tests exist | Gate-to-Coordinator orchestration, cross-isolate recovery |
| Quota Session/Grant allocation | Pure model and SQLite-backed DO tests exist | Gate ticket ordering, no duplicate Grant on uncertain response |
| Relay start/readback | Relay admission orchestrator tests exist | Gate complete/readback must precede Relay start |
| Suspend | Subscription operator transition tests exist | Gate closes and barrier resolves before D1 mutation |
| Failover | Worker failover tests exist | source/Subscription CAS, Gate epoch replacement, concurrent failover |
| Worker terminal health | Migration/schema tests exist | trigger cannot terminalize Assignment before per-Subscription Gate barrier |
| Usage exhaustion | Quota migration and ledger tests exist | deterministic exhaustion-vs-ticket ordering |
| Uncertain terminal states | Relay terminal tests exist | Gate ticket uncertainty remains separate from Grant/Coordinator uncertainty |

PR #95's R01–R14 matrix should be converted into named, deterministic tests with barriers and fault injection. Existing unit tests are not evidence that these cross-store races are already covered.

## 7. Decisions still open

1. Whether per-Subscription Admission Gate DO is the final serialization boundary or an existing equivalent can be extended.
2. Which commercial changes advance Subscription admission revision; usage counters/projections must not accidentally invalidate every connection.
3. How Assignment generation and Worker/Account binding changes are fenced atomically.
4. Whether an already accepted pending ticket may complete after Gate enters closing (PR #92 proposes yes) and how this interacts with quota exhaustion.
5. Exact ordering of Gate ticket, TCP socket preparation, Coordinator reservation and Ledger Grant.
6. Existing connection behavior after suspend, cancel, failover, credential revoke, quota exhaustion and Worker terminal health.
7. Trusted internal RPC boundary and authorization of Gate lifecycle commands.
8. Numeric Grant policy, pending deadlines, clock high-water/skew, reconnect limits, unresolved-state retention and operator escalation.

## 8. Safety boundary

This PR is documentation-only. It adds no runtime code, SQL/DDL, migration, Durable Object class/binding, secret, route, webhook, scheduler, Cloudflare resource, deployment or production activation. Keep it Draft/open/unmerged. Any implementation slice requires separate review and explicit authorization.
