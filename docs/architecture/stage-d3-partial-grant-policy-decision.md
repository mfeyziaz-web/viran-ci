# Stage D3 — Approved Partial Grant Semantics

## Decision

**Status: approved for VIRAN MVP (2026-12-25).**

The product/architecture decision is **Allow partial**. When the subscription's remaining allocatable quota is smaller than the policy's requested Grant size, the Quota Ledger may issue a partial Grant equal to:

`min(requestedBytes, availableQuotaBytes)`

The resulting `grantedBytes` must be a positive safe integer. Relay may start when the authoritative Ledger readback confirms that positive Grant and all existing identity, lease, Coordinator, and fencing checks pass.

If available quota is zero (or negative due to an invariant violation), no Grant is issued and Relay admission is rejected. No zero-byte connection is admitted.

No separate `minimumGrantedBytes` threshold is approved for MVP. Do not invent one, infer one from package quota/duration, or add a configuration knob for it without a new decision.

## Existing implementation alignment

The current pure Quota Ledger model already computes:

`grantedBytes = Math.min(requestedBytes, available)`

and rejects when `available <= 0`. The Relay admission readback already requires `grantedBytes > 0` and `grantedBytes <= requestedBytes`.

This decision therefore confirms the existing partial-allocation semantics; it does not authorize changing quota accounting, settlement evidence, or terminal reconciliation.

## Required tests before policy runtime wiring

Add or verify deterministic tests at the Quota Ledger model/DO boundary:

1. When available quota is greater than requested bytes, grantedBytes equals requestedBytes.
2. When available quota is positive but smaller than requestedBytes, grantedBytes equals the exact available amount.
3. When available quota is zero, issuance fails with quota exhaustion and creates no Grant or reservation.
4. When available quota is negative or occupied-byte arithmetic violates invariants, fail closed with no mutation.
5. The ledger invariant holds after both full and partial reservations.
6. A retry with the same Grant ID and identical immutable request returns the same partial Grant without reserving twice.
7. Reusing the Grant ID with changed requested bytes or timestamps conflicts.
8. Relay admission accepts a positive partial Grant only after authoritative readback and rejects zero, missing, mismatched, uncertain, or expired Grants.
9. Settlement charges only authoritative reported usage, releases the full reserved amount, and does not charge the unused portion of a partial/full Grant.
10. No minimum-granted threshold is silently enforced by the policy resolver, Admission Saga, Ledger, or Relay bridge.

Tests must cover state non-mutation on rejected paths. Do not use reserve-before-forward bridge counters as authoritative settlement evidence.

## Relationship to the policy snapshot contract

The versioned policy snapshot continues to record the policy's `requestedBytes`, not a precomputed `grantedBytes`. The Ledger remains the sole atomic authority that caps the actual reservation against current available quota. The snapshot must not cache a quota pre-read or treat it as an allocation guarantee.

The immutable snapshot/retry requirements in `stage-d3-grant-policy-snapshot-contract.md` remain in force. A retry reuses the same requested size and timestamps; Ledger idempotency returns the same persisted Grant result.

## Unchanged constraints

- Model A: one Grant per connection; no in-connection renewal.
- Grant expiry remains bounded by subscription expiry and Coordinator lease.
- Reporting cutoff remains the existing expiry + 600,000 ms compatibility window; it is not a reservation-release deadline or retention/write-off policy.
- Uncertain Grants retain reserved quota until trustworthy reconciliation.
- Uncertain Coordinator records continue to occupy their slot.
- No automatic timeout settlement or release.
- No numeric requestedBytes, maximum size, TTL, lease margin, reconnect backoff, or unresolved-retention period is selected here.

## Scope

This is a decision record only. It does not change runtime code, SQL, migrations, bindings, secrets, routes, webhooks, schedulers, Cloudflare resources, deployment, or production behavior. The PR must remain Draft/open/unmerged.
