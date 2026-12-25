# VIRAN — Admission Gate decision log: G2

**Status:** Approved by the project owner  
**Approval date:** 2026-12-26  
**Scope:** Architecture decision only; implementation is not authorized by this record.

## Decision

Adopt a monotonic `subscriptionAdmissionRevision` as the authorization revision checked by the per-Subscription Admission Gate.

Increment this revision only when a change can alter authorization for a new connection, including:

- Subscription lifecycle state changes that affect admission (activation, suspension, cancellation, revocation, or exhaustion);
- changes to the authorized Assignment, its generation, Worker, or Account binding;
- Credential issuance/rotation/revocation or endpoint-authorization changes that affect whether a new connection may be admitted.

Do **not** increment it for ordinary usage-counter updates, quota telemetry, health telemetry, or other operational observations that do not change admission authorization.

Every admission ticket must bind the exact revision observed at the trusted authorization boundary. The Gate must reject stale or mismatched revisions and must not infer authorization from a stale D1 read or from a revision supplied by the customer.

## Required invariants

1. The revision is monotonic and never reused or decremented.
2. Every authorization-relevant writer must participate in the revision protocol; direct SQL writers and triggers may not silently bypass it.
3. Revision changes and the corresponding authorization-state mutation must have a reviewed atomicity/CAS contract.
4. Unknown write outcomes require authoritative readback; elapsed time alone is not evidence that a revision change did or did not commit.
5. The revision fences new admissions only. Existing Relay connections, Grants, Quota reservations, and Coordinator slots remain governed by their separate evidence-backed lifecycle protocols.

## Explicit non-decisions

This approval does not choose the final implementation mechanism for incrementing the revision, authorize a schema migration, or approve an Admission Gate runtime implementation. Those require a separately reviewed implementation plan and tests covering every lifecycle writer, trigger, concurrent update, retry, and unknown outcome.

No DDL, migration, runtime code, Durable Object binding, secret, route, webhook, scheduler, Cloudflare resource, deployment, production activation, or merge is authorized by this decision.
