# VIRAN — Stage 0: Admission Gate lifecycle-writer inventory (baseline audit)

**Audit baseline:** `42fe02de422b1f2e17acd89c296543468fec82f6`  
**Status:** Partial source-backed inventory; not a claim that every possible writer has been proven exhaustive.  
**Scope:** Read-only inspection of repository source, migrations, Worker entrypoint and Wrangler configuration. No runtime, SQL, migration, binding, secret, route, scheduler or Cloudflare changes.

## 1. Executive result

The current repository has no Admission Gate Durable Object implementation, export, binding or SQLite class migration. The Worker entrypoint exports `QuotaLedgerDO`, `ProvisionerReplayDO`, and `ConnectionCoordinatorDO`; the Wrangler test environment binds those three classes. No Admission Gate is present in the inspected `src/index.ts` or `wrangler.jsonc`.

The current lifecycle authority is distributed across D1 service code and SQL triggers. The most important bypasses to resolve before implementation are:

1. Worker terminal-health trigger directly fails all live Assignments for the Worker.
2. Quota usage/settlement triggers can update Subscription quota counters and set Subscription status to `exhausted`.
3. Subscription suspension service directly revokes Assignments, quota lease projections and Credentials, then suspends Subscription in a D1 batch.
4. Failover service creates and activates a new Assignment and fails the old Assignment in a D1 batch.
5. Credential issuance/rotation directly changes active Credential rows under D1 guards.
6. Commerce intake creates pending Subscription rows; later provisioning/activation has a separate orchestration path that needs explicit review for its final status/Assignment activation boundaries.

These paths do not currently share a Gate protocol or a monotonic `subscriptionAdmissionRevision`.

## 2. Confirmed direct D1 writers and lifecycle paths

| Path | Confirmed effect | Gate/revision implication |
|---|---|---|
| `src/services/subscription-operator-transitions.ts` | In a D1 batch, revokes provisioning/active/draining Assignments, revokes active quota lease projections, revokes active Credentials, then updates active Subscription to suspended. | Must become Gate-first; distinguish D1 quota lease projection from Quota Ledger Grant settlement and Coordinator closure. |
| `src/services/worker-failover.ts` | Inserts failover decision/candidates, provisioning target Assignment, capacity reservation/items/events; commits capacity; may fail old active/draining Assignment; activates target Assignment; emits notification outbox. | Must close Gate and resolve tickets before source/target lifecycle mutation; target activation needs exact Subscription and source Assignment CAS. |
| `src/services/commerce-provisioning-intake.ts` | Claims `subscription.provision.requested` outbox event; creates deterministic `pending_provision` Subscription and provisioning job; advances Order to provisioning. | Pending creation is not admission authorization, but bootstrap and later activation must establish a Gate projection/revision before opening admissions. |
| `src/services/active-credential-issuance.ts` | Validates current Subscription/Assignment/Worker/Account; rotates prior active Credential and inserts new active Credential in a D1 batch. | Credential rotation changes authorization for new connections and must participate in G2 revision + G4 Gate lifecycle. Existing connections remain G6 separate. |
| `src/services/commerce-provisioning-job-runner.ts` | Claims/retries/completes provisioning jobs and checks active Subscription/Assignment/Credential conditions. | Job state is not itself the final admission authority; inspect all downstream service calls and final activation writes before classifying it as a lifecycle writer. |
| `src/services/quota-ledger-outbox-projection.ts` | Projects Grant issuance/settlement/uncertainty/revocation into D1 `quota_leases`, inbox and registry. | Projection state is not the Gate or DO authority. Uncertain projection preserves held reservation; do not treat it as settlement or slot release. |
| `src/services/data-plane-source-lifecycle.ts` | Activates/rotates/revokes Data Plane signing keys and source instances. | This is report-source identity lifecycle, not proven Subscription Credential lifecycle. Review separately for report authorization/reconciliation; do not conflate with Gate without an explicit dependency. |
| `src/services/cloudflare-worker-resource-reconciliation.ts` | Updates Worker infrastructure metadata such as `infrastructure_state`, Cloudflare resource ID and workers.dev flags. | Inspected writes do not update Worker health `status`; distinguish infrastructure readiness from terminal health. |
| `src/services/cloudflare-worker-deployment-reconciliation.ts` | Updates Worker deployment metadata and `infrastructure_state`. | Inspected writes do not update Worker health `status`; deployment reconciliation is not the terminal-health writer. |
| `src/services/cloudflare-worker-version-reconciliation.ts` | Updates uploaded/active version metadata and `infrastructure_state`. | Inspected writes do not update Worker health `status`; deployment/version state must not be confused with health state. |
| `src/services/order-operator-transitions.ts`, `wallet-checkout.ts`, `wallet-deposits.ts`, `src/telegram/wallet-commands.ts` | Order/payment/wallet and admin command flows; the inspected candidate paths do not directly update Subscription or Assignment lifecycle status. | Keep payment/order lifecycle separate; follow any outbox events into commerce intake/provisioning. |

### Specific failover CAS gap observed

The inspected `worker-failover.ts` final D1 batch updates the old Assignment only when its ID and status are active/draining, then activates the new provisioning Assignment by ID/status. The batch shown does not include an exact active Subscription status/revision predicate or exact source Assignment generation/status predicate as a prerequisite to target activation. A suspension or competing lifecycle transition between source read and final batch therefore requires a dedicated race test and guarded mutation before Gate integration is considered safe.

## 3. Confirmed SQL trigger writers and guards

### 3.1 Initial schema: `migrations/0001_initial_schema.sql`

- `trg_usage_batch_validation_apply` updates Subscription `used_bytes` and `reserved_bytes`; the initial definition can set Subscription `status='exhausted'` when quota is reached. The trigger is later replaced by migration 0009.
- `trg_failover_activation_requires_committed_capacity` guards activation of a failover Assignment using selected Worker, decision identity and committed capacity. The inspected trigger does not establish a Gate barrier or check current Subscription lifecycle revision.
- `trg_worker_assignment_terminal_release_capacity` emits capacity accounting/release records when an Assignment becomes ended/failed/revoked. This is infrastructure capacity accounting, not Connection Coordinator slot release or Grant settlement.
- `trg_worker_terminal_health_fails_assignments` runs after Worker status becomes unhealthy/disabled/deleted and directly changes every provisioning/active/draining Assignment for that Worker to failed. This is the highest-priority multi-Subscription Gate bypass. It must be redesigned as durable lifecycle intent/fan-out before terminal Assignment updates are permitted.
- Assignment transition guards constrain allowed state changes but do not serialize with a Subscription Admission Gate.

### 3.2 Subscription lifecycle guards: `migrations/0004_subscription_transition_guards.sql`

- `trg_subscriptions_status_transition_guard` limits allowed Subscription status transitions.
- `trg_subscription_suspend_requires_safe_shutdown` requires no live Assignment, no active quota lease and no active Credential before active→suspended. This matches the existing direct D1 shutdown batch; it does not prove Quota Ledger Grant settlement or Coordinator closure.
- `trg_subscription_reactivation_requires_ready_service` requires a ready service path and preserved entitlements for suspended→active.
- These guards are useful D1 invariants but do not implement Gate-first serialization, monotonic admission revision, or cross-DO fencing.

### 3.3 Quota and usage lifecycle: `migrations/0009_quota_unified_reservation_v3.sql`

- `trg_quota_do_settlement_apply` applies Grant settlement to Subscription `used_bytes` and `reserved_bytes` and records reservation release evidence.
- The replacement `trg_usage_batch_validation_apply` applies stream usage to Subscription counters and can set Subscription status to `exhausted` when quota is reached.
- `trg_quota_stream_finalization_apply` releases the specific stream lease's remaining reservation based on finalization evidence.
- These are accounting authorities and must remain atomic with their own receipts/evidence. Gate integration must not block or corrupt usage accounting; exhaustion must be coordinated with admission authorization without pretending a D1 trigger and a DO command are one transaction.

### 3.4 Credential and provisioning guards

- `migrations/0011_credential_assignment_binding.sql` and `0012_idempotent_credential_issuance.sql` guard Credential insertion, Assignment/Worker/Account binding and idempotent issuance.
- `migrations/0053_commerce_provisioning_intake_jobs.sql` creates durable provisioning job state and transition guards; it does not itself establish an Admission Gate.
- `migrations/0054_commerce_credential_issuance_intents.sql` adds credential-intent identity and issue guards. Its issuance guard verifies active Assignment/Credential relationships, but this is not a Gate ticket or a monotonic admission revision.
- `migrations/0014_worker_infrastructure_operations.sql` and `0015_worker_infrastructure_audit_integrity.sql` guard infrastructure operation/event state; these do not replace Worker health lifecycle coordination.

## 4. Scheduler and entrypoint inventory

At the audited baseline, `src/index.ts` has one `scheduled()` handler with these dispatched jobs:

1. `dispatchQuotaOutboxScheduler` when `QUOTA_LEDGER` is bound.
2. `dispatchWorkerFailoverNotificationBatch` when Telegram bot token is configured.
3. `dispatchDueWorkerInfrastructureReconciliations` when valid Cloudflare account token keyring is available.

The scheduled handler does not itself contain a Subscription expiry scheduler or Admission Gate lifecycle dispatcher. This is a statement about the inspected entrypoint, not proof that no external/manual invocation or other deployment exists.

Public fetch routes in the inspected entrypoint:
- `/telegram/webhook`
- gated `/internal/data-plane/key-challenge`
- `/health`
- all other paths return not found.

No public VLESS/WebSocket route or Admission Gate internal RPC route is wired in this entrypoint at this baseline.

Wrangler test configuration binds `QUOTA_LEDGER`, `PROVISIONER_REPLAY`, and `CONNECTION_COORDINATOR`; no Admission Gate binding or class migration is present. The inspected default config does not show production bindings. Do not infer live Cloudflare resources from this local configuration.

## 5. Separate authorities that must not be conflated

- Subscription D1 status/revision: commercial authorization projection.
- Admission Gate: serialization of future admission and lifecycle barriers.
- Connection Coordinator: per-Worker connection slot and connection lifecycle.
- Quota Ledger: per-Subscription Session, Grant and quota accounting.
- D1 `quota_leases`: projection of Quota Ledger/usage state; a held uncertain reservation is not a settlement.
- Capacity reservation triggers: Worker/Assignment infrastructure capacity accounting, not connection slot release.
- Worker `status`: health/availability; Worker `infrastructure_state`: Cloudflare resource/deployment readiness. They are distinct dimensions.
- Data Plane signing-key/source-instance lifecycle: authenticates usage/report sources; not automatically the same as customer VLESS Credential lifecycle.

## 6. Gaps and next audit work

This inventory is source-backed but deliberately not declared exhaustive. Before Stage 0 is closed, perform the following:

1. Search every migration (all 54 files present at the audited tree) for triggers that write `subscriptions`, `worker_assignments`, `workers`, `subscription_credentials`, and `quota_leases`; record the final active definitions after DROP/CREATE replacement order.
2. Search every SQL template and D1 batch in the complete `src/` tree for INSERT/UPDATE/DELETE against those tables, including less obvious generic helpers and test-only fixtures.
3. Trace every caller of the listed services, including Telegram/admin routes, internal handlers, scheduled tasks, and any unreferenced/manual operation entrypoints.
4. Verify whether `commerce-provisioning-job-runner.ts` invokes Assignment activation, Worker allocation and Credential issuance in downstream calls, and identify the exact final D1 write boundary.
5. Inspect all Worker health status mutation paths and prove whether any direct writer exists besides the terminal-health trigger.
6. Inspect quota exhaustion paths across all reporting modes and ensure every one has a Gate lifecycle handoff while preserving accounting receipts.
7. For every writer, add a matrix row for: table/columns, direct or trigger, caller, expected current state, CAS/revision bump, Gate barrier, readback, idempotency key, unknown-outcome recovery and tests.
8. Do not label the inventory complete until each source path is covered by repository-wide search evidence and every dynamic SQL/trigger edge has been reviewed.

## 7. Priority order for Gate integration

1. Replace Worker terminal-health direct Assignment mutation with durable per-Worker lifecycle intent and per-Subscription Gate fan-out.
2. Coordinate quota exhaustion with Gate admission closure while preserving usage/settlement trigger atomicity.
3. Convert suspend/cancel/reactivate and failover to Gate-first lifecycle orchestration with exact D1 CAS and readback.
4. Include Credential rotation/revocation and endpoint authorization changes in `subscriptionAdmissionRevision`.
5. Add Gate bootstrap/projection and integrate the G3 Relay admission sequence.
6. Add G7 internal service identity/operation authorization, command replay protection and fencing to every Gate/Coordinator/Ledger command family.
7. Keep existing connection terminal/reconciliation separate under G6; do not free reservations or slots based only on Gate closure.

## 8. Safety boundary

This audit is documentation only. It does not authorize implementation, DDL/SQL, migrations, Durable Object classes/bindings/exports, secrets, routes, webhooks, schedulers, Cloudflare resources, deployment, production activation or merge. No unrelated Cloudflare resource may be modified. All PRs remain Draft/open/unmerged.
