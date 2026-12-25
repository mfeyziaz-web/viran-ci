# Stage D3 — Admission Gate ADR Gap and Impact Review

**Status:** Review findings; not an approval or implementation authorization  
**Parent proposal:** PR #97, commit `b9989aeb40b26fac27a5bfcd85d08d431956cbe1`  
**Source baseline:** PR #94 lifecycle mutation matrix and PR #96 implementation-readiness audit  
**Purpose:** Test the proposed ADR against already-audited lifecycle writers and approved VIRAN invariants before asking for final architecture decisions.

## 1. Executive conclusion

The per-Subscription Admission Gate is a coherent candidate for serializing new admissions against subscription lifecycle changes. It should remain a proposal until the gaps below are closed. In particular, PR #97's lifecycle sequence does not yet cover every already-identified authorization-changing writer.

No code, DDL, migration, binding, route, scheduler, Cloudflare resource or production action is authorized by this review.

## 2. High-priority gaps

### G-01 — Quota exhaustion is a lifecycle writer, not merely a counter check

The lifecycle mutation matrix identifies a usage-stream trigger path that can change Subscription status to `exhausted` when quota is consumed. PR #97 says exhaustion must serialize through the Gate, but its Gate-first lifecycle protocol does not specify how this trigger-driven transition is intercepted.

Required design:
- Identify the exact ingestion/settlement linearization point at which the last available bytes become consumed.
- Ensure no new Gate ticket can be admitted after the authoritative exhaustion point.
- Avoid a split outcome where D1 marks the Subscription exhausted while the Gate remains open, or the Gate closes while valid usage accounting is lost.
- Define deterministic recovery for unknown D1/DO outcomes and preserve the existing reservation/settlement invariants.

This is a blocker for lifecycle integration, not something a Subscription revision counter alone solves.

### G-02 — Credential rotation/revocation needs an explicit lifecycle path

The proposal mentions credential/endpoint authorization revision only conditionally. The audited credential issuer rotates prior active credentials and writes the replacement in D1, while suspension revokes credentials directly. Neither path currently participates in a Gate barrier.

Required design:
- Decide whether credential rotation invalidates only future admissions or also requires active Relay connections to terminate.
- If it affects new admissions, route the D1 credential authorization change through the same Gate-first protocol and include the relevant credential revision in the admission snapshot.
- Keep existing connection termination and Grant/Coordinator settlement as separate evidence-backed workflows.

### G-03 — Worker terminal-health fan-out needs a failure-state contract

Replacing direct Assignment terminalization with lifecycle intent/outbox is necessary for Gate ordering, but it creates a multi-Subscription workflow. The proposal does not yet fully define what happens when one Worker is terminally unhealthy while one or more affected Gates are unavailable or uncertain.

Required design:
- Persist the Worker health intent and affected Subscription set/version.
- Make per-Subscription Gate closure idempotent and independently recoverable.
- Define when the Worker may be marked terminal and how partial progress is represented.
- Ensure no Assignment is terminalized before its own Gate barrier; do not pretend that Gate closure repairs an already-broken Worker or closes existing connections.

### G-04 — Gate bootstrap and projection freshness are not specified

The proposal assumes a Gate has an authoritative current epoch/revision/Assignment projection, but does not define first creation, recovery, or reconciliation when that projection is missing or stale.

Required design:
- Define a single trusted bootstrap path from authoritative D1 state.
- Bind bootstrap to exact Subscription revision, Assignment ID/generation, Worker and Account.
- Ensure a stale D1 read cannot initialize or reopen a Gate after a newer lifecycle mutation.
- Missing, conflicting or unverifiable projection must fail closed; never infer a valid projection from a cached Credential or Worker Coordinator record.

### G-05 — “No bypass writer” must be an enforceable inventory, not an aspiration

PR #94 found direct suspension, failover, Worker-health-trigger, quota-exhaustion and credential paths. PR #97 correctly requires every writer to use the protocol, but does not yet assign an explicit conversion/verification plan to each writer.

Before lifecycle integration, maintain a writer matrix with:
- source path / trigger / scheduler;
- state and columns mutated;
- Gate operation and expected revision/generation;
- D1 CAS predicate;
- retry/readback behavior;
- tests proving the old bypass is disabled.

The currently audited paths are evidence, not proof that every possible external or future writer has been found.

### G-06 — Admission ordering needs a precise side-effect boundary

PR #97 places Quota Ledger provisioning before Gate `beginAdmission`, while describing the Gate as the boundary before Coordinator or Quota Ledger side effects. Existing provisioning may create/reconcile the per-Subscription Ledger and Registry state, even though it does not create a connection Session or Grant.

Clarify the invariant as one of:
- Gate blocks all Quota Ledger mutations, requiring provisioning after ticket creation; or
- harmless/idempotent Ledger provisioning is explicitly allowed before the Gate, while all connection-specific effects (Session, Grant and Coordinator reservation) remain after a positive Gate ticket.

The second option appears compatible with the existing PR #73 behavior, but it must be stated and tested rather than left ambiguous. Also verify that socket preparation before the Gate is bounded, authenticated, payload-free, and closed on rejection.

## 3. Impact review of the seven proposed ADR decisions

| ADR | Impact / review result | What must be fixed before approval |
|---|---|---|
| G1 — Per-Subscription Gate | Strong fit: Coordinator is per Worker; Ledger is per Subscription; neither owns lifecycle authorization. | Specify bootstrap, recovery, RPC identity and fail-closed behavior. |
| G2 — Monotonic Subscription admission revision | Necessary to fence stale lifecycle reads; `updated_at` is not a safe substitute. | Publish exact revision-advancing event matrix, including quota exhaustion, credential changes, endpoint changes, failover and operator actions. Preserve Assignment generation as a separate check. |
| G3 — Admission order | Mostly compatible with existing D3 saga and PR #73 Ledger provisioning. | Resolve G-06; specify snapshot/Gate ticket idempotency and stale socket disposal. |
| G4 — Gate-first lifecycle | Correct serialization direction for D1 lifecycle writers. | Add quota exhaustion and credential lifecycle paths; define unknown outcomes and no-reopen recovery. |
| G5 — Worker health trigger redesign | Required to prevent trigger bypass. | Design durable fan-out intent, partial progress, terminal status semantics and recovery before trigger changes. |
| G6 — Existing connections | Correctly keeps Gate closure separate from connection termination and quota settlement. | Requires an explicit product/security decision by lifecycle cause; do not infer one universal behavior. |
| G7 — Trusted internal RPC | Required; customer-controlled fields must not choose policy, revision, epoch or transition commands. | Define authenticated caller identity, authorization per command, replay protection, DO-side fencing and audit visibility. |

## 4. Decisions that can safely carry forward from already-approved constraints

These are not new approvals; they restate existing project decisions and safety boundaries:

1. Model A remains one Grant per connection; no in-connection renewal.
2. Allow partial remains approved: a positive partial Grant may start Relay; no minimum-grant threshold is added.
3. Grant settlement, quota reservation release, Coordinator slot release and Gate closure are separate state transitions. One must never be inferred from another.
4. Unknown outcomes remain uncertain; elapsed time, local WebSocket close, D1 Lease revocation or Gate closure alone cannot settle a Grant or release a Coordinator slot.
5. No automatic timeout-based settlement, reservation writeoff or slot release is introduced.
6. No public/customer API may supply Grant policy, trusted timestamps, admission epochs, Assignment generations or internal Gate commands.
7. No production route, live Cloudflare resource, deployment or customer traffic is included in architecture approval.

## 5. Decisions that still require explicit user choice

These should not be silently defaulted:

- Whether to adopt the per-Subscription Gate as the final architecture (G1).
- The exact Subscription admission revision event matrix and schema strategy (G2).
- The final order and permitted pre-ticket side effects (G3).
- Gate-first lifecycle protocol including quota exhaustion and credential changes (G4).
- Worker terminal-health intent/fan-out semantics (G5).
- Behavior of already-active connections after suspension, cancellation, failover, credential revocation, quota exhaustion and Worker failure (G6).
- Trusted internal RPC identity and authorization model (G7).

Numeric Grant policy remains a separate unresolved workstream: requested/min/max bytes, TTL, lease safety margin, pending deadlines, clock high-water handling, reconnect limits, unresolved retention and operator escalation. Nothing in this review chooses those values.

## 6. Recommended next design sequence

1. Amend the ADR proposal with G-01 through G-06.
2. Produce a complete lifecycle writer-to-Gate conversion matrix, including quota exhaustion and credential rotation/revocation.
3. Specify Gate bootstrap/recovery and Worker-health fan-out state machines.
4. Only then present G1–G7 for explicit approval.
5. After approval, implement pure models and deterministic tests first; do not begin DDL/migrations or runtime integration until their own review gate.
6. Keep public Relay route, live Cloudflare tests and production deployment behind separate explicit approvals.

## 7. Safety statement

This document is an evidence-based design review only. It does not approve PR #97's recommendations, select the final Admission Gate architecture, authorize numeric Grant policy, or permit implementation. Keep this PR Draft/open/unmerged.
