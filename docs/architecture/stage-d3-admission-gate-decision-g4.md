# Stage D3 — Approved Admission Gate Decision G4

**Status:** Approved by the project owner on 2026-12-26  
**Scope:** Architecture decision only. This record does not authorize implementation.

## Decision

Lifecycle transitions that affect authorization for new connections must be serialized through the per-Subscription Admission Gate before the corresponding D1 commercial state is changed.

This applies at minimum to suspension, cancellation/revocation, reactivation, Assignment failover or replacement, and other authorization-relevant transitions identified by the lifecycle-writer inventory.

## Required protocol

1. The lifecycle orchestrator issues an idempotent, deterministically identified command to move the Gate from `open` to `closing`, bound to the expected Subscription admission revision and relevant Assignment identity/generation.
2. Once closing is authoritative, the Gate rejects new admission tickets.
3. Tickets created before the close barrier must be authoritatively resolved. A ticket may be completed or safely aborted only with the evidence required by the admission protocol. Unknown outcomes remain `uncertain` and block the barrier.
4. After the barrier is satisfied, the orchestrator performs the D1 lifecycle mutation with exact compare-and-swap predicates for the expected Subscription revision/status and Assignment identity/generation.
5. The orchestrator reads D1 back and verifies the exact target state; a zero-row CAS or unknown write outcome is not success.
6. For suspension, cancellation, or revocation, the Gate remains closed. For an authorized transition such as successful failover/reactivation, the Gate may be updated to the verified new projection and reopened at the new admission revision only after authoritative readback.

## Safety invariants

- No new admission may cross a Gate that is closing or whose projection/revision is stale or uncertain.
- A D1-only mutation must not bypass the Gate protocol for authorization-relevant lifecycle changes.
- A stale lifecycle worker must not reopen a Gate over a newer revision or Assignment generation.
- Timeouts and elapsed leases alone must never resolve uncertain tickets, reopen the Gate, settle a Grant, release quota reservations, or release Connection Coordinator occupancy.
- Gate closure controls future admissions only. Existing Relay connections, Grants, quota reservations, and Coordinator slots require their own separately authorized, evidence-backed terminal procedures.
- D1 lifecycle state, Gate state, Quota Ledger state, and Connection Coordinator state remain distinct authorities; no cross-store atomicity is assumed.

## Recovery

All retries use the same deterministic command IDs and immutable payloads. After a lost response, the orchestrator reads the Gate and D1 state back and classifies the exact expected state, exact target state, or conflict/uncertainty. It must not infer success from a timeout or create a new command identity for the same operation.

If Gate closure succeeds but the D1 mutation fails, the Gate stays closed until a separately verified recovery completes or an authorized safe target is established. It must not reopen merely to restore availability.

## Relationship to prior decisions

- **G1:** One dedicated Admission Gate Durable Object per Subscription is the serialization boundary.
- **G2:** The Gate validates the monotonic `subscriptionAdmissionRevision`.
- **G3:** Connection-specific Coordinator reservation and Quota Session/Grant creation occur only after a Gate ticket is obtained.
- **G4:** Lifecycle changes affecting admission authorization close and drain the Gate barrier before the guarded D1 mutation.

## Explicitly not decided or authorized

This decision does not select policies for terminating existing connections after suspend/cancel/failover, does not define automatic settlement or release of uncertain Grants/Coordinator slots, and does not approve numeric Grant sizing/TTL or timeout/retention values.

No runtime code, SQL/DDL, migration, Durable Object binding, secret, route, webhook, scheduler, Cloudflare resource, deployment, production activation, or merge is authorized by this architecture approval.
