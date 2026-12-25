# Stage D3 — Serialized Admission Gate Protocol

## Status and scope

Design-only protocol refinement stacked after PR91. This document does not authorize implementation, D1 DDL/migrations, a new Durable Object binding, Worker runtime changes, scheduler/alarms, public routes, customer traffic, Cloudflare resources, deployment, or merge.

Existing product decisions remain unchanged: Model A (one Grant per connection, no in-connection renewal), Allow partial (any positive Grant may start Relay), and fail-closed handling of uncertain terminal usage/connection state.

## 1. Problem and required linearization

A D1 read followed by a Durable Object command is not atomic. A Subscription can be revoked or an Assignment can be replaced after a Snapshot is persisted but before Coordinator/Quota Ledger admission is complete. A revision column and immutable Snapshot detect stale inputs but do not serialize the lifecycle mutation against an in-flight admission.

The protocol therefore needs one durable, serialized authorization boundary per Subscription. The candidate is a per-Subscription Admission Gate Durable Object. Its only responsibility is admission authorization and lifecycle fencing; it does not replace the per-Worker Connection Coordinator or per-Subscription Quota Ledger.

The linearization point for a new connection is the Gate's successful `beginAdmission` transaction. A lifecycle transition linearizes when the Gate atomically changes from `open` to `closing`, preventing any later admission ticket. Tickets accepted before that point are pre-existing in-flight work and must be resolved before the lifecycle transition can commit.

## 2. Gate durable state

One Gate is keyed by the canonical Subscription ID. Its durable state contains:

- `subscriptionId` and a monotonically increasing `admissionEpoch`;
- current admission state: `open`, `closing`, or `closed`;
- current authorized Subscription revision and commercial status projection;
- current authorized Assignment ID, generation, Worker ID, and Account ID;
- transition ID, transition kind, expected source epoch/revision/generation, target revision/generation, and transition status;
- durable admission ticket records keyed by immutable `requestId`, including canonical payload hash, epoch, Assignment generation, Coordinator/Quota identities, state, and final readback evidence;
- durable command receipts keyed by command ID and payload hash.

Published Gate state is authoritative only for the fields and lifecycle transitions explicitly owned by this protocol. It must not be reconstructed from `updated_at` or telemetry.

## 3. Admission ticket state machine

Ticket states: `pending`, `admitted`, `aborted`, `uncertain`.

### Begin

`beginAdmission` is an atomic Gate transaction. It succeeds only if Gate state is `open`, the requested Subscription revision/admission epoch matches the current value, the Assignment ID/generation/Worker match the current authorized binding, and the request ID has not been used with a different canonical payload. It records a `pending` ticket and returns a signed-by-identity (not a bearer credential) ticket reference bound to request ID, epoch, Assignment generation, and payload hash.

A duplicate request with the exact same immutable payload returns the existing ticket. Reusing the request ID with changed identity, policy, timestamps, Grant inputs, or payload hash is an idempotency conflict.

### Complete

The Admission Saga may proceed with deterministic Coordinator and Quota Ledger commands only after the pending ticket is durably read back. The Saga then verifies Coordinator reservation, Ledger Session/Grant identity and positive Grant amount, and Coordinator activation. Only after authoritative readback of all required side effects may `completeAdmission` atomically change the ticket from `pending` to `admitted`.

No Relay payload may be forwarded before `completeAdmission` succeeds and is read back as `admitted`.

A ticket acquired before Gate enters `closing` may still complete. This is intentional: it was authorized before the lifecycle transition's linearization point. The transition waits for that ticket to become `admitted` or safely `aborted`.

### Abort and uncertainty

`abortAdmission` is permitted only when authoritative readback proves no Coordinator reservation, Quota Session, or Grant side effect was applied and no command remains in flight. A local exception, timeout, lost response, elapsed deadline, or failed readback is not proof of no side effect.

If any DO command may have been sent and its outcome cannot be established, the ticket becomes `uncertain`. An uncertain ticket blocks the lifecycle barrier until deterministic replay/readback resolves it. No time-based cleanup, ticket expiry, quota release, or slot release is allowed.

An `admitted` ticket is not later converted to `aborted`. Its active connection lifecycle is handled by Coordinator/Relay/Quota rules, not by erasing the Gate ticket.

## 4. Lifecycle transition protocol

Gate transition states: `none`, `closing`, `d1_committed`, `uncertain`, `complete`.

### Begin transition

`beginTransition` is a deterministic, idempotent Gate command carrying transition ID, kind (`revoke_subscription`, `suspend_subscription`, `replace_assignment`, or another explicitly supported lifecycle operation), expected current epoch/revision/Assignment generation, and target intent.

Inside one Gate transaction it verifies the expected current state and changes `open` to `closing`. From that point, every new `beginAdmission` is rejected. Existing pending tickets remain valid and may complete; no new ticket can be created.

### Barrier

The Gate reports the transition barrier clear only when every ticket accepted before `closing` is either `admitted` or authoritatively `aborted`. `uncertain` and unresolved `pending` tickets keep the barrier blocked. Elapsed time is never a substitute for ticket resolution.

### D1 commit

Only after the barrier is clear may the lifecycle orchestrator perform a D1 transaction with compare-and-swap predicates on the expected Subscription revision and Assignment generation/status. It writes the new Subscription state/revision and/or Assignment lifecycle state/generation as one D1 transaction.

If the D1 write outcome is unknown, read back the exact rows and operation identity. Exact target state means committed; exact source state permits replay of the same deterministic D1 operation; any mixed or conflicting state remains uncertain and the Gate stays `closing`.

### Finish transition

After authoritative D1 readback, `commitTransition` advances the Gate epoch and installs the new authorized projection.

- Subscription revoke/suspend: Gate becomes `closed` (or remains closed for suspended state); no new admission is allowed.
- Assignment replacement/failover: Gate remains closed while D1 changes are reconciled; it may return to `open` only after the new Assignment is active, its Worker/account binding is verified, and the Gate stores the new Assignment ID/generation/Worker and new Subscription admission revision.
- If D1 commit fails and authoritative readback proves the source state is unchanged, a separate idempotent `abortTransition` may reopen the exact prior epoch/binding. If the result is unknown or mixed, remain `closing` and reconcile; never reopen on timeout.

Opening the Gate after failover is a separate final step. D1 activating the new Assignment does not itself authorize traffic while the Gate remains closed.

## 5. Existing active connections are separate

Closing the Gate prevents new connection tickets; it does not silently terminate or release already admitted connections.

After Subscription revoke, an explicit existing-connection revocation workflow must act on the known Coordinator/Quota identities and follow current fail-closed terminal evidence rules. After Assignment failover, the product must separately decide whether old connections drain, continue until their own terminal event, or are revoked. This document does not choose that policy.

Never release a Coordinator slot or Grant reservation merely because the Gate is closed, an Assignment changed, or a Subscription was revoked.

## 6. Cross-store crash recovery

All Gate, Coordinator, and Ledger command IDs are deterministic and versioned from immutable request/transition identity. Each command ID is bound to a canonical payload hash. A retry must reuse the exact same command ID and exact same payload.

Recovery sequence:

1. Load the immutable D1 Snapshot and verify its canonical hash.
2. Read Gate ticket/transition state by stable request/transition ID.
3. Replay only the same deterministic command payloads for unresolved operations.
4. Read back Gate, Coordinator, and Quota Ledger authoritative state after every command whose response was lost or uncertain.
5. Complete or abort the Gate ticket only when all required evidence is authoritative.
6. Commit D1 lifecycle state only after the Gate barrier is clear; finish/reopen Gate only after D1 readback proves the exact target state.

Concurrent isolates processing the same request must converge to one Gate ticket, one Coordinator reservation, one Quota Session, and one first Grant. A D1-only worker lease is not sufficient fencing unless every affected DO validates a monotonically newer fencing generation.

## 7. Required invariants

1. No admission ticket is created while Gate is `closing` or `closed`.
2. Every accepted ticket binds one exact Subscription admission epoch and Assignment generation.
3. A lifecycle transition cannot commit while any pre-transition ticket is unresolved.
4. No ticket is aborted without proof that no downstream side effect occurred or remains in flight.
5. No Relay payload is forwarded before Gate ticket, Coordinator state, and Ledger Grant are all authoritatively admitted.
6. D1 lifecycle state cannot be reported committed until the exact CAS target is read back.
7. Gate cannot reopen after an uncertain D1 result or mixed state.
8. Closing/revoking the Gate never implies existing connection closure, Grant settlement, reservation release, or Coordinator slot release.
9. Exact retries are idempotent; changed payload under the same request/command/transition ID is rejected.
10. All admission and lifecycle code paths must use the Gate protocol; no alternate direct path may bypass it.

## 8. Required race and crash tests

- Admission wins Gate transaction immediately before revoke: revoke changes Gate to closing, waits for the ticket, and cannot commit D1 revoke until that ticket is admitted or safely aborted.
- Revoke wins Gate transaction first: later admission is rejected without Coordinator or Ledger side effects.
- Assignment replacement races with admission: exactly one serialized outcome; old-generation tickets cannot be created after closing.
- Two concurrent isolates call `beginAdmission` with identical request and payload: one ticket is created and both receive the same result.
- Same request ID with changed Assignment generation, credential version, policy snapshot, Grant bytes, or timestamps is rejected.
- Gate command response lost after commit: exact replay/readback returns the same ticket/transition state.
- Coordinator reserve succeeds but response is lost: ticket remains pending/uncertain until same command replay/readback proves the single reservation.
- Ledger Session/Grant succeeds but response is lost: same Grant identity and outbox event are observed; no duplicate Grant is created.
- Coordinator activation succeeds but response is lost: readback resolves the existing connection; no second reservation or Grant.
- Crash after all DO side effects but before `completeAdmission`: recovery reads all DO state and completes the same ticket once.
- Crash after Gate enters closing but before D1 mutation: Gate remains closed to new admissions; recovery either proceeds after barrier or aborts transition only with source-state proof.
- D1 lifecycle write commits but response is lost: readback identifies exact target and Gate finishes transition once.
- D1 lifecycle write fails before commit: Gate remains closing until source-state readback and explicit safe abort.
- D1 target is mixed/inconsistent: Gate remains closing; no new admission.
- An uncertain ticket cannot be expired or aborted by time.
- Subscription revoke closes new admissions but does not falsely mark active Coordinator/Quota state closed or released.
- Assignment failover opens only with the exact new active Assignment generation; old generation is rejected.

## 9. Decisions still required before implementation

- Confirm the per-Subscription Gate as the selected serialization boundary versus any already-existing authoritative lifecycle gate discovered in the repository.
- Define the complete set of Subscription fields and events that advance the admission revision; separate commercial authorization changes from usage projections that must not advance it.
- Define Assignment generation immutability and the atomic D1 update contract for each failover path.
- Decide old-connection behavior after failover (drain, continue, or revoke) and after subscription suspension/revocation.
- Define operator escalation for permanently uncertain tickets without weakening fail-closed behavior.
- Review the exact public/internal RPC boundary and prevent customer/admin callers from invoking raw Gate completion or force-abort operations.

No numeric Grant policy, pending timeout, cleanup retention, or automatic uncertain-state release is selected here.

## Safety boundary

Design only. No SQL, DDL, migration, Worker runtime, Durable Object binding, scheduler, public route, customer traffic, secret, webhook, Cloudflare resource, deployment, production activation, or merge.