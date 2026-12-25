# Stage D1: Fenced Endpoint Verification and Commerce Issuance Orchestration Plan

**Status:** design/audit only  
**Parent:** PR46 offline endpoint evidence contracts and evaluator  
**Base:** PR46 head  
**Scope:** integration sequence, lease fencing requirements, identity continuity, failure handling, and offline test plan  
**Non-goals:** live Cloudflare API calls, live TLS/WebSocket probes, credentials or account tokens, D1 migrations, Worker deployment, public routes, Relay, Telegram webhook, or production activation.

## 1. Purpose

PR46 supplies normalized endpoint evidence contracts and a pure evaluator. It does not connect those contracts to commerce provisioning. Before implementation, VIRAN needs an explicit orchestration contract that proves an endpoint belongs to the exact Worker Assignment being provisioned, remains the same revision through credential issuance, and cannot be committed by a stale Job Runner lease.

This plan records the current integration boundary and the required order. It does not authorize live adapters or production actions.

## 2. Current repository facts

The current code establishes these separate capabilities:

1. `commerce-provisioning-intake.ts` creates pending Subscriptions and durable provisioning Jobs from paid Order Item snapshots. It explicitly does not allocate a Worker, issue a credential, or call Cloudflare.
2. `commerce-provisioning-job-runner.ts` claims Jobs with a fenced lease and offers complete/retry settlement. It does not perform provisioning orchestration.
3. `commerce-credential-intent-store.ts` stores an encrypted Intent under a live Job lease. Its immutable identity includes Job, Subscription, Assignment, Worker, and `endpointRevision`.
4. `active-credential-issuance.ts` revalidates the active Subscription, Assignment, Worker, Account, and VLESS config-to-service-URL binding. Its public input has no Job ID, lock token, or lease deadline.
5. PR46 adds offline Deployment/Probe contracts and a pure evaluator. It does not implement Cloudflare or network adapters, nor does it call the evaluator from commerce.
6. `completeCommerceProvisioningJob` requires an active Subscription, Assignment, and matching active Credential. It does not currently require the parent Order to be in a completed/provisioned state.

These are independent components today. Their presence must not be interpreted as an already integrated provisioning pipeline.

## 3. Required orchestration sequence

The future orchestrator must be a separate service with injected ports. It must not be added as hidden side effects to the current intake function.

### Phase A — Claim and establish assignment

1. Claim one provisioning Job using the existing fenced lease.
2. Validate that the Job still owns a live lease before every durable transition.
3. Resolve or create exactly one eligible Worker Assignment using the approved resource-demand snapshot and capacity accounting rules.
4. Re-read the Assignment, Subscription, Worker, Account, and endpoint metadata from authoritative D1 state. Do not trust caller-supplied IDs or stale in-memory objects.
5. If no eligible Worker or authoritative capacity exists, leave the Job retryable or fail it with a typed reason; do not create a Credential Intent.

**Blocker:** the current intake and Job Runner do not implement normal Worker allocation. A future integration must not assume that a suitable Assignment already exists merely because the credential issuer requires one.

### Phase B — Establish trusted endpoint evidence

6. Build `ExpectedWorkerIdentity` from the exact active Assignment and authoritative Worker/Account records.
7. Validate and normalize the endpoint metadata. A parseable URL is not proof of deployment provenance or live service health.
8. Obtain the active Deployment snapshot from an injected `WorkerDeploymentReader`.
9. Generate a short-lived cryptographically random probe challenge and execute an injected `EndpointProbe` against the exact endpoint tuple.
10. Pass the normalized observations and injected current time to `StrictEndpointEvidenceEvaluator`.
11. Continue only for `endpoint_verified`. Any unavailable, malformed, stale, ambiguous, or mismatched evidence must fail closed.

The adapter implementations remain a separate approval and implementation stage. Mock tests must remain offline.

### Phase C — Bind evidence to the encrypted Intent

12. Use the evaluator's immutable `revisionId` as `endpointRevision` in the Intent identity.
13. Persist the encrypted Intent under the current live Job lease. The caller must decrypt and use the exact row returned by the store, never a locally generated candidate after a concurrent insert.
14. Before issuance, re-read the Assignment and Worker endpoint identity. Recompute or revalidate the evidence revision and require exact equality with the Intent's `endpointRevision`.
15. If the endpoint, Deployment, active Version, Assignment, or Worker identity changed, do not issue from the old Intent. Preserve the existing encrypted record for audit/recovery and require a new fenced attempt with fresh evidence; do not silently rewrite an immutable Intent.

### Phase D — Issue and settle

16. Decrypt the stored Intent using its exact identity and key version.
17. Issue the Credential only through the existing issuer's strict Subscription/Assignment/Worker/config validation.
18. Read back the Credential through the ownership-scoped Resolver and verify exact Subscription, Assignment, Worker, and active status.
19. Mark the Intent issued under the current live lease.
20. Complete the Job only after all persisted state is read back and consistent.

## 4. Critical lease-fencing gap

The current issuer accepts `subscriptionId`, `assignmentId`, `workerId`, config, idempotency key, and timestamp. It does not accept or verify the provisioning Job's lock token or lease deadline.

Therefore, a caller-side lease check followed by `issueVlessCredential` is not sufficient: the lease can expire or be reclaimed between the check and the issuer's D1 writes. A stale runner could then issue a Credential after losing ownership.

Before Job Runner integration, a separate design and implementation must make credential issuance lease-fenced at the database write boundary. At minimum:

- The issuance write batch must prove the same Job ID, Subscription ID, lock token, processing status, and `locked_until > now` at the point each state-changing statement executes.
- Credential rotation, Credential insert, and lookup-hash insert must not partially succeed when lease ownership is lost.
- A zero-row or ambiguous write must be reconciled by exact idempotency-key readback; it must never be treated as success based only on an external return value.
- A reclaimed Job with a new lock token must prevent the old runner from issuing, marking the Intent issued, or completing the Job.
- Tests must cover lease expiry immediately before issuance, expiry during the issuance boundary, reclaimed token, concurrent retry, and readback after an unknown result.

The existing fenced Intent store and fenced Job settlement do not close this issuer gap by themselves.

## 5. Identity and revision invariants

The following values must remain equal throughout one successful attempt:

- Job ID and current lock token;
- Order Item and Subscription IDs;
- Assignment ID and Worker ID;
- Cloudflare Account ID and Script Name;
- canonical endpoint tuple and its fingerprint;
- active Deployment ID and sole 100-percent Version ID;
- evaluator `revisionId` and Intent `endpointRevision`;
- issued Credential's Subscription, Assignment, and Worker references.

No customer email, Cloudflare account email, token, UUID, plaintext VLESS config, raw provider response, or challenge secret may enter public configuration, normal logs, or unencrypted Intent columns.

The endpoint revision is evidence of one observed Deployment/Probe combination, not a permanent guarantee. Its `expiresAt` must be checked before use; a stale revision cannot authorize a later issuance.

## 6. Job and Order settlement

The existing completion guard checks active Subscription, Assignment, and matching active Credential. Before orchestration is connected, review whether completion must also require:

- the parent Order is in the intended final status;
- the Order Item belongs to that Order and Subscription;
- the Assignment and Credential still match the Job's Order Item;
- the endpoint evidence revision has not expired at the final authorization boundary.

The Order status transition must be atomic with successful Job completion or have a separately documented idempotent reconciliation protocol. Do not mark an Order completed merely because every external step returned success.

## 7. Failure and retry policy

| Condition | Required result |
|---|---|
| No eligible Worker / unknown capacity | No Credential Intent; retry or typed terminal failure |
| Deployment reader unavailable | Unknown evidence; no issuance |
| Probe timeout / failed TLS / failed WebSocket / challenge mismatch | No issuance |
| Multiple active Versions or not exactly 100% | No issuance |
| Evidence stale or endpoint revision changed | Re-probe; never reuse stale authorization |
| Intent store reports lease lost | Stop; no issuer call |
| Job lease lost before or during issuance | No stale writes; new owner reconciles by idempotency readback |
| Credential issuer returns ambiguous result | Read back by exact idempotency key and verify all identities |
| Resolver cannot confirm exact active Credential | Do not mark Intent issued or complete Job |
| Intent issue/readback conflict | Preserve state; stop and surface typed failure |

Unknown outcomes must remain unknown until readback resolves them. Do not release capacity, rotate credentials, or mark success by guessing.

## 8. Required offline integration tests

The future implementation PR must include deterministic D1/SQLite and mock-port tests for:

1. no Assignment means no endpoint probe and no Intent;
2. endpoint metadata parse success without Deployment/Probe proof is insufficient;
3. wrong Account, Script, Worker, endpoint fingerprint, Deployment, Version, or artifact digest blocks issuance;
4. two active Versions or non-100-percent allocation blocks issuance;
5. stale/future/skewed evidence blocks issuance;
6. expired evidence between probe and Intent persistence blocks issuance;
7. endpoint revision change after Intent persistence blocks issuance;
8. the Intent stores only ciphertext and the exact evidence revision;
9. concurrent Intent builders converge on the persisted winner;
10. lease expiry/reclaim before, during, and after the issuance boundary blocks stale writes;
11. Credential idempotency replay returns only the exact matching active credential;
12. a mismatched Resolver readback prevents Intent issue and Job completion;
13. failed Order/Order Item consistency checks prevent completion;
14. all failure paths are retry-safe and do not duplicate Credentials or capacity reservations;
15. existing quota, ledger, and accounting tests remain unchanged and green.

## 9. Implementation slices after this plan

Keep the work separated so each security boundary can be reviewed independently:

1. **Lease-fenced issuer design and tests** — close the critical stale-runner gap before any Job Runner orchestration.
2. **Assignment/allocation contract audit** — prove normal commerce provisioning can create and read back a valid Assignment using approved capacity snapshots.
3. **Endpoint adapter design** — review Cloudflare API permissions/schema and independent probe transport; no live calls until separately approved.
4. **Offline orchestration service** — compose mocks, evaluator, Intent store, issuer, Resolver, and Job settlement under the fenced lease.
5. **Live adapter proposal** — separate approval required; no deployment or account mutation is implied.

Do not combine all five slices into one PR.

## 10. Explicit safety boundary

This document authorizes no Cloudflare API token creation, permission changes, live API calls, DNS changes, Worker upload/version/deployment, workers.dev activation, route/domain creation, real endpoint probe, D1 migration/binding, Durable Object namespace, Relay route, Telegram webhook, cron, or production activation.

All PRs remain Draft/open/unmerged unless the user explicitly approves a merge.
