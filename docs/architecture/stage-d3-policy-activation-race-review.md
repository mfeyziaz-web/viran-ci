# Stage D3 — Policy Activation Race Review Addendum

## Status

Review addendum for PR88. This document resolves one concurrency ambiguity found during review of the durable Grant policy catalogue and snapshot-store design. It is documentation only; it does not authorize SQL, migrations, runtime integration, numeric policy values, Cloudflare resources, deployment, or PR merge.

## Finding

PR88 correctly requires immutable published policy versions, a singleton activation pointer, and a durable snapshot before Coordinator or Quota Ledger side effects. However, the application-level sequence “read active pointer and policy, calculate/hash snapshot, then insert snapshot” spans separate D1 operations.

A concurrent activation/retirement can occur between the read and insert. Without an explicit conditional insert protocol, an attempt could persist a snapshot based on a policy version that was no longer active/published at the serialization point, or be rejected inconsistently. Merely saying “use a transactionally consistent policy read/insert” is not an executable contract when application code must calculate the canonical hash between reads and writes.

## Required resolution: conditional snapshot insert against the observed activation revision

1. Read the singleton activation row and immutable published policy version. Capture the exact revision, policy ID, policy version, and content hash observed.
2. Build and validate the complete canonical snapshot in trusted application code using that immutable policy content. Calculate its canonical hash before any side effect.
3. Insert the snapshot with one atomic conditional D1 write whose source/guard checks all of the following at the insert serialization point:
   - singleton activation row still has the exact observed revision and policy ID/version;
   - referenced policy row still has status published;
   - policy content hash still equals the observed hash;
   - request ID has not already been used by a different snapshot.
4. The conditional insert must not silently succeed with zero inserted rows. The caller must distinguish “inserted exactly one row” from “activation/policy guard no longer matches”.
5. If the activation/policy guard no longer matches, do not call either Durable Object. Re-read the current pointer and policy, rebuild the snapshot with the new policy and newly captured issue time, then attempt the insert again under the same request identity only if no snapshot was previously persisted and no DO side effect was attempted.
6. If the request ID already exists, read the existing snapshot and compare every canonical field and the hash. Exact equality means replay the persisted snapshot unchanged. Any difference is an idempotency conflict; never overwrite or recalculate the existing snapshot.
7. Only after exactly one snapshot row is durably inserted may the attempt transition to admission_in_progress and issue Coordinator/Quota Ledger commands.

The conditional write should be implemented as a single SQLite statement (for example, an INSERT … SELECT … WHERE EXISTS (…) guarded by the observed activation revision and policy content hash), or another D1-supported atomic pattern proven by integration tests. Do not split the final activation check and snapshot insert into independent requests.

## Activation and retirement serialization

- Pointer replacement and retirement of the prior active policy must be one atomic D1 transaction/batch with a revision compare-and-swap.
- The replacement target must be published before activation.
- The old version becomes retired in the same atomic operation that moves the pointer away from it; there must never be a committed pointer to a retired version.
- Snapshot insertion and pointer replacement/retirement are serialized by SQLite/D1 writes:
  - If snapshot insertion commits first, it validly pins the still-published policy version; a later activation may retire that version, and the snapshot remains replayable.
  - If activation/retirement commits first, the old revision/status guard fails and the attempt must resolve the new active policy before any DO command.
- Existing snapshots may continue to reference retired policy versions. Retirement blocks only new snapshots, not retries of already persisted snapshots.

## Required tests before implementing the D1 schema

1. Snapshot insert wins race: snapshot is persisted against revision N; activation then moves to N+1 and retires the old version; retry reads the exact persisted snapshot and does not resolve the new pointer.
2. Activation wins race: activation moves to N+1 and retires the old version before conditional insert; insert creates zero rows; no Coordinator or Ledger command is issued; attempt resolves the new policy.
3. Same revision but policy hash mismatch: insert fails closed and no DO command is issued.
4. Concurrent activation CAS: only one writer can advance the expected revision; loser observes conflict and cannot retire the newly active version.
5. Duplicate identical request: unique conflict resolves to the exact existing snapshot and replays it.
6. Duplicate changed request: same request ID with changed policy, issue time, identity, bytes, lease, or fencing token is an idempotency conflict.
7. Crash after successful insert but before admission state update: recovery finds the persisted snapshot and resumes from it; it does not re-resolve policy or recapture time.
8. Zero-row conditional insert is never interpreted as success and never advances to admission_in_progress.

## Scope and safety

This addendum does not choose numeric requested bytes, Grant TTL, safety margin, pending deadline, reconnect limits, or unresolved-balance retention. It does not change Allow partial, Model A, or the fail-closed terminal contract. It does not authorize SQL/migration/runtime implementation or any production action.