# Stage D3 — Admission Gate Architecture Decision Proposal

**Status:** Proposed; not approved  
**Baseline:** PR #96 implementation-readiness audit, code SHA `d101ede42733f80450b720a03635a2d57ae08795`  
**Purpose:** Turn the identified open design questions into explicit recommendations for review. This document does not authorize implementation.

## 1. Recommended architecture

Adopt a **per-Subscription Admission Gate Durable Object** as the single serialization boundary for whether a new connection attempt may create Coordinator or Quota Ledger side effects.

Keep the three responsibilities separate:

| Component | Owns | Does not own |
|---|---|---|
| Admission Gate (proposed) | Admission epoch, authorized Assignment projection, pending/admitted/aborted/uncertain tickets, lifecycle closing barrier | Quota bytes, Grant settlement, Worker connection capacity |
| Connection Coordinator (existing, per Worker) | Atomic connection slot occupancy, connection state and fencing token | Subscription lifecycle authorization |
| Quota Ledger (existing, per Subscription) | Subscription quota, Sessions, Grants, usage settlement and outbox | Current Worker Assignment authorization |

**Why:** the existing Coordinator is keyed by Worker and the Ledger by Subscription. Neither can serialize all Subscription lifecycle changes and new admission attempts without conflating ownership.

**Decision requested:** approve this three-boundary model, or reject it in favor of a documented alternative before G1.

## 2. Recommended identity and revision contract

A Gate's current authorization projection should bind:
- `subscriptionId`;
- monotonic `admissionEpoch`;
- D1 `subscriptionAdmissionRevision`;
- `assignmentId` and monotonic Assignment `generation`;
- `workerId` and `accountId`;
- Subscription status and commercial expiry;
- credential/endpoint authorization revision if those can change independently of Assignment generation.

A ticket binds the exact values above plus immutable request/snapshot identity and canonical payload hash.

### D1 revision recommendation

Add an explicit monotonic admission revision rather than relying on `updated_at`. Increment it only for authorization-relevant changes, such as:
- active/suspended/cancelled/revoked/expired lifecycle transitions;
- active Assignment identity/generation/Worker/Account changes;
- credential authorization revocation/rotation if rotation is intended to invalidate new admission;
- endpoint or routing changes that alter the authorized service destination.

Do **not** increment it for ordinary usage counter, quota projection, telemetry, last-seen or unrelated metadata updates. Quota exhaustion must still serialize through the Gate, with a clearly defined quota-authoritative check; a revision counter alone cannot represent available bytes.

Assignment generation remains its own monotonic identity. A Subscription revision must not be used as a substitute for checking exact Assignment generation.

**Decision requested:** approve the explicit revision approach and review the exact list of revision-advancing events before schema work.

## 3. Recommended admission sequence

1. Authenticate the request and re-read current D1 Subscription, Credential, Assignment, Worker and Account state.
2. Load or create the immutable Grant policy/admission snapshot in D1 using activation-revision CAS. Retries reuse the exact persisted snapshot and timestamp.
3. Ensure Quota Ledger provisioning is complete. Provisioning alone must not create a connection Session or Grant.
4. Prepare the destination socket/bridge without forwarding customer payload. If preparation fails, no Gate ticket or Coordinator/Grant side effect is created.
5. Call Gate `beginAdmission` with snapshot ID/hash, deterministic request ID, exact Subscription revision, Assignment generation and Worker/Account binding. This is the authorization linearization point.
6. Gate atomically creates or replays one pending ticket. Changed payload under the same request ID is a conflict.
7. Only after a positive Gate ticket readback, run the existing deterministic Coordinator reserve → Ledger Session/Grant admission → Coordinator activation saga. Every cross-DO call uses stable command IDs and immutable payload hashes.
8. Read back the exact Coordinator active record and positive open Grant. Then mark the Gate ticket admitted with a deterministic command and read it back.
9. Only after all three authorities (Gate, Coordinator, Ledger) agree may Relay start or customer payload be forwarded.
10. On known pre-side-effect failure, abort the ticket only with proof that no downstream command was sent. After any possibly-sent command, retain uncertain and recover by exact command replay/readback; never use elapsed time as proof.

### Socket preparation ordering

Recommendation: prepare the destination socket before creating a Gate ticket, but after current D1 identity checks and immutable snapshot persistence. This avoids holding a pending ticket during DNS/TCP setup. The Gate must revalidate the exact current epoch/Assignment projection at `beginAdmission`; a stale prepared socket is closed if Gate admission rejects. No payload may be forwarded before the full admission barrier.

**Decision requested:** approve this ordering or specify another ordering and its pending-ticket failure semantics.

## 4. Recommended lifecycle sequence

For every authorization-affecting lifecycle transition:

1. Read exact current Subscription revision and Assignment generation.
2. Gate transitions `open → closing` with deterministic command ID and expected epoch/revision.
3. Gate rejects new tickets and returns the outstanding ticket set/state.
4. Resolve every pre-existing ticket by exact replay/readback. Known no-side-effect tickets may abort; unknown outcomes remain uncertain and block the barrier.
5. Once all earlier tickets are admitted or safely aborted, Gate reports a durable barrier for that exact epoch.
6. D1 commits the lifecycle change with CAS on exact expected Subscription revision, Subscription status and Assignment ID/generation/status. Zero changed rows is not success.
7. Read back the exact D1 target state.
8. For suspension/cancellation/revocation, Gate remains closed. For failover/reactivation, update Gate projection to the verified new Assignment and advance epoch before reopening.
9. If the D1 write outcome is unknown, read back by stable lifecycle request ID and exact state. If D1 did not commit, keep Gate closing until evidence-based reconciliation; never reopen on timeout.

Gate closure only blocks new admission. It does **not** settle Grants, release quota reservations, close existing Coordinator connections, or free Worker slots.

**Decision requested:** approve Gate-first lifecycle serialization and closed-on-uncertainty behavior.

## 5. Worker terminal health and trigger policy

The current Worker terminal-health trigger directly fails Assignment rows. That is incompatible with a Gate barrier because it mutates Assignment state before per-Subscription Gate closure.

Recommendation:
- Replace direct trigger-driven Assignment terminalization with durable lifecycle intent/outbox creation only.
- A trusted orchestrator enumerates affected Subscriptions, closes each Gate and resolves its tickets.
- Only after every affected Subscription barrier is complete may the Worker terminal state and Assignment terminal transitions commit under exact CAS.
- If any Gate is uncertain/unavailable, retain a visible pending terminal-health workflow and do not claim all Assignments safely transitioned.
- Ensure no alternate trigger, operator command, scheduler, repair task or data-plane writer can bypass this protocol.

This creates a multi-Subscription fan-out workflow and requires explicit partial-progress/recovery behavior.

**Decision requested:** approve this trigger-to-intent redesign before changing the trigger or Worker status workflow.

## 6. Existing connections: explicit non-goal

This proposal makes no change to already admitted connections. Gate close does not:
- revoke or close an active Coordinator record;
- settle or release a Grant;
- convert reserved bytes to consumed bytes;
- release a slot;
- infer peer delivery or clean close.

Existing-connection behavior after suspension, cancellation, failover, credential revoke, quota exhaustion and Worker terminal health remains a separate product/security decision. Until separately approved, preserve current fail-closed terminal evidence rules.

## 7. Trusted internal command boundary

Gate lifecycle commands must be callable only by trusted Worker-side orchestration, not by customer-facing request fields or arbitrary public routes. Customer input cannot select policy ID/version, requested bytes, Grant TTL, epochs, Assignment generation, timestamps, or Gate transition commands.

Each command must bind:
- stable command ID;
- command type and schema version;
- canonical immutable payload hash;
- exact Gate/Subscription identity;
- expected epoch/revision and fencing generation;
- trusted server timestamp where applicable.

Unknown command responses require readback by stable ID and exact payload hash. A D1-only lease does not fence a stale isolate unless the receiving DO validates a newer fencing generation.

## 8. Required decision list before implementation

| ID | Decision | Recommendation | Implementation blocked until |
|---|---|---|---|
| ADR-G1 | Gate authority | Per-Subscription Gate DO | User approval |
| ADR-G2 | Commercial revision | Explicit monotonic admission revision, separate Assignment generation | Event list and schema review |
| ADR-G3 | Admission order | D1 snapshot → Ledger provisioning → socket preparation → Gate ticket → Coordinator/Ledger admission → Gate complete → Relay | User approval |
| ADR-G4 | Lifecycle order | Gate close/barrier → D1 CAS → readback → remain closed or verified reopen | User approval |
| ADR-G5 | Worker terminal health | Trigger writes intent; orchestrator closes all affected Gates before Assignment terminalization | User approval and fan-out recovery design |
| ADR-G6 | Existing connections | Separate policy; Gate does not close or settle them | Explicit product decision |
| ADR-G7 | RPC trust | Worker-internal only; deterministic commands and DO-side fencing | Security review |

Separate numeric Grant policy decisions remain open: requested/min/max bytes, TTL, lease safety margin, pending deadlines, clock skew/high-water handling, reconnect limits, unresolved retention and operator escalation. Existing Allow partial and Model A decisions remain unchanged.

## 9. Implementation gates

No runtime/DDL work should begin until ADR-G1 through ADR-G7 are decided. After that:
1. Pure Gate model and deterministic command contracts.
2. Policy catalogue and immutable snapshot store with CAS and unknown-write recovery.
3. Gate DO and SQLite-backed concurrency/fault tests.
4. Lifecycle orchestrator and trigger conversion, including multi-Subscription Worker health fan-out.
5. Admission saga integration and Relay start barrier.
6. Evidence-based reconciliation and operational visibility.
7. Separate approval for route/runtime integration and any live Cloudflare testing or deployment.

## 10. Safety boundary

This is a proposal for decision, not an approved architecture. It adds no runtime code, SQL/DDL, migration, Durable Object class/binding, secret, route, webhook, scheduler, Cloudflare resource, deployment or production activation. Keep this PR Draft/open/unmerged until decisions are explicitly approved.
