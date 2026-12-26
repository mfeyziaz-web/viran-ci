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


## 9. Follow-up audit — complete migration-chain scan (2026-12-26)

The migration directory at this exact audit tree contains **54 numbered SQL migrations (0001–0054)**. All 54 files were enumerated and scanned for trigger definitions/replacements and direct INSERT/UPDATE/DELETE statements touching the lifecycle tables in scope.

### Final migration-chain findings

- The `trg_worker_terminal_health_fails_assignments` trigger is created in `0001_initial_schema.sql`. The full migration scan found no later DROP/replacement of this trigger. It therefore remains an active direct health→Assignment mutation path in the current schema chain: Worker status entering `unhealthy`, `disabled`, or `deleted` directly fails its provisioning/active/draining Assignments.
- The legacy `trg_usage_batch_validation_apply` from migration 0001 is explicitly dropped and replaced in migration 0009. The replacement is scoped to `data_plane_stream` leases and can set Subscription status to `exhausted` after validated usage. Do not treat the superseded legacy trigger as an additional current writer.
- Migration 0009 also defines the DO Grant settlement path and stream finalization path. Grant settlement updates Subscription used/reserved counters and records evidence; stream finalization releases only its own held reservation after its final watermark/evidence guards pass.
- Migrations 0019 and 0021 replace the quota-lease insert guard/reservation trigger definitions to permit late DO Grant projection and enforce Subscription window constraints. They do not add a separate Subscription lifecycle writer.
- Migrations 0038–0049 progressively strengthen finalization, quarantine, settlement and reservation-release evidence guards. They constrain quota state transitions; they do not create an Admission Gate or coordinate Gate/Coordinator operations.
- Migrations 0053 and 0054 add provisioning-job and Credential-issuance-intent guards. They do not establish Gate tickets, admission revisions, or an active Gate barrier.
- The scan found no later migration adding a direct Worker health writer or an Admission Gate schema/class binding.

**Audit checklist update:** item 1 in §6 (all 54 migrations and trigger replacement order) is complete for this commit tree. Items 2–8 remain open; Stage 0 remains partial.

## 10. Follow-up source trace — provisioning and entrypoint boundary

- `commerce-provisioning-job-runner.ts` only claims/retries/completes the durable job. Its completion predicate reads for an already-active Subscription, active Assignment and matching active Credential; it does not itself create or activate those resources.
- `commerce-provisioning-intake.ts` creates a `pending_provision` Subscription and a queued job, and advances the Order to `provisioning`. This is not the final activation step.
- In the inspected `src/index.ts`, the scheduled handler dispatches quota outbox processing, failover notifications and Worker infrastructure reconciliation. It does not dispatch the commerce provisioning job runner, a Subscription expiry handler, or Gate lifecycle work.
- The inspected public Telegram webhook imports bootstrap and wallet-command handling. It does not expose a customer VLESS/WebSocket route or an Admission Gate RPC route.
- Consequently, the downstream caller/final activation path for the commerce job runner is **not yet source-proven** from the inspected entrypoint. Do not assume it is scheduled or operational merely because the service module and tests exist. Trace all references and any manual/internal invocation before Gate design is considered implementation-ready.
- The failover final D1 batch still lacks a visible exact Subscription status/revision CAS and source Assignment generation CAS before target activation; this remains a confirmed race-review item, not an approved implementation change.

**Audit checklist update:** the first-pass trace of the job-runner and Worker entrypoint is complete; full repository-wide caller discovery and exact final activation writer remain open.


## 11. Follow-up source-tree scan — D1 SQL writers and call graph boundary

The audited commit tree contains 93 TypeScript/JavaScript source files under `src/`. A targeted scan was performed across the Worker entrypoint, Telegram webhook, Relay/DO modules, commerce, credential, quota, failover, usage-ingestion and Cloudflare Worker lifecycle services. This is a targeted scan, not yet a proof that every source file and every dynamic SQL construction has been exhausted.

### Direct D1 write sites confirmed in the inspected source

| File | Direct SQL effect found | Classification / remaining check |
|---|---|---|
| `src/services/subscription-operator-transitions.ts` | Updates live `worker_assignments`, active `quota_leases`, active `subscription_credentials`, then `subscriptions`. | Confirmed Subscription suspension batch; Gate-first conversion and DO evidence remain required. |
| `src/services/worker-failover.ts` | Inserts target `worker_assignments`; updates source Assignment to failed and target to active. | Confirmed failover lifecycle writer; exact Subscription revision/source generation CAS gap remains. |
| `src/services/active-credential-issuance.ts` | Revokes/rotates active `subscription_credentials` and inserts replacement Credential. | Confirmed credential lifecycle writer; caller and Gate/revision integration still need full call graph proof. |
| `src/services/quota-ledger-outbox-projection.ts` | Inserts/updates `quota_leases` for Grant issue/settlement/uncertain/revocation projection. | Projection only; not authoritative DO settlement or Coordinator slot closure. |
| `src/services/cloudflare-worker-resource-provisioning.ts`, `cloudflare-worker-resource-reconciliation.ts`, `cloudflare-worker-deployment.ts`, `cloudflare-worker-deployment-reconciliation.ts`, `cloudflare-worker-version-upload.ts`, `cloudflare-worker-version-reconciliation.ts` | Update `workers` metadata and provisioning/deployment/version state. | Inspected statements concern infrastructure metadata; they must not be counted as Worker health `status` changes. Verify exact columns in the final matrix. |

The targeted scan did not find direct SQL writes to the five target tables in the inspected Relay orchestration/DO source files; those modules call D1-facing services and DO interfaces, so their state effects must be traced at those boundaries rather than assumed absent.

### Runtime entrypoint and unresolved service callers

- `src/index.ts` exports Quota Ledger, Provisioner Replay and Connection Coordinator DO classes. Its imported runtime handlers are Telegram webhook, quota outbox scheduler, Worker failover notification dispatcher, Worker infrastructure reconciliation scheduler and Data Plane provisioner challenge handler.
- `src/telegram/webhook.ts` imports admin bootstrap and wallet-command handling. It does not import the Subscription operator transition, commerce provisioning job runner, active Credential issuance, Worker failover service, or Relay preparation service.
- `prepare-and-admit-vless-relay.ts` and its Relay/DO support modules exist in source, but the inspected `src/index.ts` does not wire a customer VLESS/WebSocket route or invoke this preparation service. The actual runtime activation boundary therefore remains unproven from the deployed Worker entrypoint.
- `commerce-provisioning-job-runner.ts` exports claim/complete/retry operations for the durable job table. The inspected entrypoint does not dispatch it, and the runner's completion check expects Subscription, Assignment and Credential to already be active. The actual service/caller responsible for final activation remains unresolved.
- `active-credential-issuance.ts` contains the Credential D1 write batch, but the inspected entrypoint and Telegram webhook do not call it. Full import/caller tracing is still needed before treating issuance as an operational runtime path.
- Worker failover notifications are dispatched by the scheduled handler; this is notification delivery, not proof that the failover decision service itself is scheduled or invoked by that handler.
- Data Plane usage ingestion is exposed through its ingress handler; its quota effects flow through the SQL migration triggers and quota projection/settlement paths. It is not a direct application-level `UPDATE subscriptions` writer in the inspected TypeScript.

### Stage 0 status adjustment

Completed:
1. Full 54-migration trigger/replacement scan at the audited tree.
2. Targeted source scan identifying the principal direct D1 writers above.
3. Initial runtime entrypoint and Telegram webhook import/dispatch trace.
4. Confirmation that the commerce job runner and Relay preparation path are not wired by the inspected main entrypoint.

Still open:
1. Exhaustive import/caller search for every lifecycle writer and helper across all 93 source files and tests.
2. Exact final activation path for commerce provisioning and Credential issuance (including whether any operator/manual path invokes them).
3. Complete per-writer matrix including CAS, revision bump, Gate barrier, readback, idempotency, unknown-outcome recovery and tests.
4. Exact Worker health `status` writer proof and all quota exhaustion modes/caller handoffs.
5. Dynamic SQL, helper-generated SQL and test-only writer inventory.

Stage 0 remains **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource or production change is authorized by this audit.


## 12. Follow-up trace — payment, credential-intent and service invocation boundaries (2026-12-26)

A further targeted read-only pass inspected the payment/deposit services, order operator transition service, Credential intent store, endpoint metadata parser, VLESS credential runtime, Relay runtime, Worker failover notification path and the relevant entrypoint imports.

- `wallet-checkout.ts` and `wallet-deposits.ts` implement wallet checkout/deposit operations. The inspected SQL does not directly create/activate a Subscription, activate an Assignment, or issue/revoke a customer Credential. Payment completion must continue through the durable commerce outbox/intake path; it is not itself proof of service activation.
- `order-operator-transitions.ts` exposes `startOrderProvisioning`; this operation advances the Order/provisioning workflow but does not establish the final active Subscription/Assignment/Credential tuple. Its complete caller chain remains unproven.
- `commerce-credential-intent-store.ts` persists and advances Credential issuance intent state. It is not the final `subscription_credentials` issuance batch; that D1 write remains in `active-credential-issuance.ts`.
- `vless-endpoint-metadata.ts` parses/validates endpoint metadata; it is not a D1 lifecycle writer.
- `active-credential-issuance.ts` exports `issueVlessCredential` and `issueNonCommerceVlessCredential`. The inspected `src/index.ts` and Telegram webhook do not call either export. Do not infer a live issuance route from the presence of the module or its tests.
- `worker-failover.ts` exports `requestWorkerFailover`; the scheduled handler imports the notification dispatcher/outbox path, not this failover decision service. The actual failover decision caller or manual invocation remains to be located.
- `internal-relay-runtime.ts` composes authentication, Coordinator, Ledger and provisioning dependencies, but composition alone does not wire a customer route. The inspected Worker entrypoint still has no VLESS/WebSocket route invoking `prepareAndAdmitVlessRelay`.
- The Worker resource/deployment/version modules contain multiple `UPDATE workers` statements. Their exact target columns must be represented in the final writer matrix; the inspected paths previously classified as infrastructure/deployment metadata must not be reclassified as health-`status` writers without a statement proving that column is changed.

### Classification and remaining proof

These checks strengthen the negative entrypoint evidence but do not prove that the exported services have no caller anywhere: internal/manual invocation, an uninspected helper, an external caller, or dynamic dispatch remains possible. The exact commerce final-activation caller, Credential issuance caller, and failover decision caller are still unresolved. The source-wide caller scan and test/fixture writer scan are not declared complete.

**Checklist:** payment/order and Credential-intent boundaries received an additional targeted pass. Stage 0 remains partial; no runtime or infrastructure implementation is authorized by this audit.


## 13. Follow-up trace — terminal Worker health and quota-exhaustion authority (2026-12-26)

### 13.1 Worker terminal-health writer: exact trigger behavior

The final migration-chain definition inspected in `migrations/0001_initial_schema.sql` is:

- `trg_worker_terminal_health_fails_assignments` fires **AFTER UPDATE OF workers.status** when the status changes to `unhealthy`, `disabled`, or `deleted`.
- In the same SQLite statement/transaction, it updates every Assignment for that Worker in `provisioning`, `active`, or `draining` to `failed`, stamps `ended_at`, and writes a reason-specific failure code/detail.
- `suspected` and `degraded` are explicitly non-terminal in the trigger comment and do not activate this trigger.
- The trigger is not a per-Subscription Gate barrier and has no fan-out progress record, Gate ticket resolution, or DO terminal evidence. It therefore remains the confirmed highest-priority bypass. A Worker health mutation can cascade to many Subscriptions inside D1 without first closing each Subscription Gate.

The targeted source inspection of Worker provisioning, resource reconciliation, deployment, deployment reconciliation, version upload and version reconciliation found `UPDATE workers` statements in those services, but the inspected paths were infrastructure/deployment/version metadata writes. The exact health-status mutation caller is **not yet source-proven**. This distinction must remain explicit: the SQL trigger is proven; the application service that changes `workers.status` has not been located exhaustively.

### 13.2 Quota exhaustion: two distinct accounting/reporting modes

The migration chain and ingestion service establish two distinct report/accounting paths:

1. **Data Plane stream usage**
   - `ingestDataPlaneUsageReport` validates the signed/report identity and lease window, inserts one `usage_batches` row as `received`, then changes it to `validated` in a D1 batch.
   - The final active `trg_usage_batch_validation_apply` definition is the replacement in migration 0009 (and later strengthening migrations). For a `data_plane_stream` lease it increments Subscription `used_bytes`, decreases the matching held reservation by the reported bytes, and changes Subscription status to `exhausted` when `used_bytes` reaches `quota_bytes` (for status active/suspended). This status change is a SQL-trigger side effect of the validated usage batch, not a separately invoked application lifecycle service.
   - The trigger also updates the stream lease's consumed/remaining/reservation accounting. Stream finalization is a different evidence path: `trg_quota_stream_finalization_apply` accepts a final watermark only under its identity, sequence, and pending-batch guards; it releases only that lease's remaining held reservation and finalizes that lease. This finalization is not by itself a general-purpose Gate or Coordinator closure command.
   - The usage ingestion handler does not itself call an Admission Gate lifecycle handoff. The current schema therefore has a direct accounting-trigger-to-`exhausted` transition without the approved Gate barrier.

2. **Quota Ledger DO final Grant settlement**
   - The v2 Grant settlement path is defined by the quota settlement triggers and settlement receipt/inbox records. The DO outbox projection updates D1 `quota_leases`; it is not itself the authoritative DO Grant settlement.
   - Grant settlement updates Subscription used/reserved counters and records settlement evidence. It must not be conflated with stream usage ingestion or stream final watermark release.
   - The inspected quota projection/dispatcher path does not establish a Gate ticket/barrier or Coordinator terminal release. A settlement-induced quota exhaustion handoff to Admission Gate is not yet source-proven.

**Important boundary:** The approved G6 rule still applies. Subscription admission closure after quota exhaustion must not imply existing-connection Grant settlement, release of unresolved quota reservation, or Coordinator slot release. Those require their own valid terminal evidence.

### 13.3 Credential issuance and commerce orchestration boundaries

- The commerce Credential intent store persists the intent; migration 0054 guards intent identity and requires a matching already-active Credential when an intent transitions to issued. It does not create that Credential.
- `active-credential-issuance.ts` performs the actual Credential rotation/insert in a D1 batch. For a commerce job lease, its SQL predicates verify the current job lease token before rotation/insert and include a constraint-failing sentinel so a lost lease aborts the whole batch. This is a useful local idempotency/ownership guard, but it is not a Subscription Gate barrier or admission-revision bump.
- The public Worker entrypoint and Telegram webhook inspected at this SHA do not import the credential issuance service, the commerce job runner, or the failover decision service. Exact internal/manual/external callers remain unproven.

### 13.4 Stage 0 checklist update

Newly source-proven:
- Exact Worker terminal-health trigger event and affected Assignment statuses.
- Stream usage validation as the D1 event that can exhaust a Subscription.
- Stream final-watermark reservation release as a distinct evidence-guarded transition.
- Credential issuance's D1 lease-token ownership checks and the separate role of the Credential intent record.

Still open:
- Exhaustive discovery of the application caller that changes `workers.status` to terminal values.
- Full source-wide call graph for `requestWorkerFailover`, `issueVlessCredential`, commerce activation and credential issuance, including internal/manual/external entrypoints.
- Exhaustive SQL writer matrix, including all `workers` update target columns and dynamic/helper-generated SQL.
- Tests/fixtures that directly mutate lifecycle tables or simulate trigger side effects.
- A complete handoff/recovery matrix for every quota exhaustion cause and every lifecycle writer.

Stage 0 remains **partial**. This section records audit findings only; it does not authorize implementation, migrations, runtime wiring, Cloudflare resources or production activation.



## 14. Follow-up trace — runtime composition and lifecycle test fixtures (2026-12-26)

### 14.1 Relay runtime composition is not route activation

A targeted read of `internal-relay-runtime.ts`, `prepare-and-admit-vless-relay.ts`, `vless-credential-runtime.ts`, `vless-credential-issuance.ts`, and the Worker entrypoint establishes these boundaries:

- `createInternalRelayRuntime` constructs the internal authentication/Coordinator/Ledger dependency composition; it is not itself a public customer route.
- `prepareAndAdmitVlessRelay` is an exported preparation/admission service. The inspected `src/index.ts` still does not wire a customer VLESS/WebSocket route to it.
- `vless-credential-issuance.ts` builds credential configuration; it is not the D1 issuance/rotation writer. The actual D1 writer remains `active-credential-issuance.ts`.
- The public entrypoint exports the existing DO classes and dispatches Telegram, quota outbox, failover notification, infrastructure reconciliation and Data Plane challenge handlers. No Admission Gate class/binding or customer Relay route is present in that entrypoint at this audited SHA.

These are exact entrypoint/composition findings, not proof that no separate deployment, test harness, manual caller or external orchestration exists.

### 14.2 Test and fixture writers observed

A targeted read of lifecycle-related tests found direct SQL setup/mutation patterns that must be separated from production writers in the final inventory:

- `test/worker-failover.test.ts` imports and directly invokes `requestWorkerFailover`; its fixture directly inserts Workers, Subscriptions and Assignments, and later changes Worker status to `unhealthy` in a test scenario.
- `test/active-credential-issuance.test.ts` directly seeds active Subscription/Worker/Assignment rows and contains a test-only source-Assignment failure plus target-Worker/Assignment setup for failover-related issuance behavior.
- `test/commerce-provisioning-intake.test.ts` imports `issueVlessCredential` from the active issuance module in a test scenario; the test exercises the service boundary but does not establish a production caller.
- `test/subscription-operator-transitions.test.ts` directly seeds Subscription, Worker, Assignment, quota lease and Credential rows.
- `test/data-plane-usage-ingestion.test.ts` directly seeds the lease/Subscription/Worker/Assignment graph and deliberately mutates `quota_leases` through many reporting, revocation, uncertainty, finalization and reservation-release cases. It includes dynamic test SQL mutations; these are test fixtures/assertions, not production lifecycle service entrypoints.
- `test/prepare-and-admit-vless-relay.test.ts` and `test/relay-admission-orchestrator.test.ts` exercise Relay preparation/admission components without proving a public route is wired.

The tests provide useful service and trigger coverage, but direct fixture SQL can bypass production CAS/Gate paths by design. The final matrix must label every such write as test-only and identify which invariant is tested versus merely seeded.

### 14.3 Stage 0 status

Newly source-proven in this follow-up:
- Internal Relay runtime composition and exported Relay preparation are separate from customer route wiring.
- Credential configuration builder is separate from the D1 Credential issuance writer.
- The listed lifecycle tests directly seed or mutate lifecycle/projection rows; these writes must not be mistaken for production writers.
- A commerce intake test invokes the Credential issuance service directly, which is test evidence, not proof of the production commerce caller chain.

Still open:
- A source-wide import/call-site inventory across all 93 source files and test helpers, including dynamic imports, indirect callbacks and manual/external entrypoints.
- The exact application writer that changes Worker health `status` to terminal values.
- The complete production caller chain for failover decisions, Credential issuance and final commerce activation.
- A complete test/fixture SQL writer inventory and per-test mapping to the production invariant it validates.
- The final per-writer matrix for CAS, admission revision, Gate barrier, readback, idempotency, unknown-outcome recovery and tests.

Stage 0 remains **partial**. This addendum is documentation-only and does not authorize implementation, DDL, runtime wiring, Cloudflare resources, deployment or production activation.


## 15. Follow-up source call-site and Worker-status scan (2026-12-26)

A further targeted read-only pass inspected the current PR tree at `60267e068c03662363f7248bec89e9da3f084c07`, including the Worker entrypoint, Telegram webhook/commands, failover and credential issuance services, commerce intake/job runner/order transitions, subscription operator transitions, quota projection/usage ingress, Worker infrastructure operations/reconciliation, Worker resource provisioning, deployment/version reconciliation, Data Plane source lifecycle, Relay preparation/orchestration and selected DO modules.

### Confirmed boundaries from this pass

- `src/index.ts` still exposes only the Telegram webhook, the gated Data Plane key-challenge route, health and not-found handling. Its scheduled handler dispatches quota outbox, failover **notification** delivery and Worker infrastructure reconciliation. It does not import the failover decision service, Credential issuance service, commerce job runner, or a customer VLESS/WebSocket route.
- `src/telegram/webhook.ts` and `src/telegram/wallet-commands.ts` do not contain references to `requestWorkerFailover`, `issueVlessCredential`, `issueNonCommerceVlessCredential` or `startOrderProvisioning` in the inspected source.
- `src/services/worker-failover.ts` exports `requestWorkerFailover`. Its final D1 batch changes the source Assignment to failed and the target provisioning Assignment to active. The inspected activation batch still does not show an exact Subscription status/admission-revision CAS or a source Assignment generation CAS as a precondition to target activation.
- `src/services/active-credential-issuance.ts` exports `issueVlessCredential` and `issueNonCommerceVlessCredential`; the actual D1 Credential rotation/insert remains here. Commerce issuance checks the provisioning-job lease token in the guarded batch. This is a local job-ownership guard, not a Gate barrier or admission-revision bump.
- `src/services/commerce-provisioning-job-runner.ts` claims/retries/completes jobs and verifies that the active Subscription/Assignment/Credential tuple already exists; it is not itself the final activation writer. `commerce-provisioning-intake.ts` creates the pending Subscription/job, while `order-operator-transitions.ts` advances Order state to provisioning.
- `src/services/subscription-operator-transitions.ts` remains a direct D1 suspension writer: its batch revokes live Assignments, active quota-lease projections and active Credentials before changing Subscription status to suspended. It has no Gate command in the inspected path.
- Worker resource provisioning, resource reconciliation, deployment, deployment reconciliation, version upload and version reconciliation contain multiple `UPDATE workers` statements. The inspected statements update infrastructure/deployment/version metadata; they are not evidence of writes to Worker health `status`. The exact application-side writer of Worker health `status` remains unlocated in this pass.
- `src/services/data-plane-source-lifecycle.ts` changes Data Plane source/key status. This remains a separate report-source authorization lifecycle, not evidence of customer Credential or Subscription lifecycle mutation.
- Quota usage exhaustion remains a migration-trigger side effect, not an observed Gate-aware application handoff in the inspected ingestion/projection path. Stream finalization and Grant settlement remain distinct evidence-bearing accounting transitions.

### Scope limitation and remaining Stage 0 work

This pass is a targeted call-site scan, not a complete import graph. It does **not** establish that the exported failover or Credential issuance services have no internal, manual, test-only, dynamically imported or external caller. The full 93-file source tree and all test/helper SQL writers have not yet been individually mapped to a per-writer matrix. The exact application-side Worker health status writer, final commerce activation caller, all quota-exhaustion handoffs, dynamic SQL and complete test-fixture mutation inventory remain open.

**Checklist update:** the entrypoint/Telegram negative findings and the metadata-vs-health distinction were rechecked at the current PR tree; the failover and Credential writer boundaries were re-read. Stage 0 remains **partial**. No implementation, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment or production activation was performed.



## 16. Source-wide lifecycle symbol/DML scan and trigger handoff review (2026-12-26)

A repository-tree enumeration at the PR head `2ded5f99a0b17901c8fe6ac39a253db45c72eb74` found 93 production `src/**/*.ts(x)/js(x)` files. Each source file was fetched at that exact commit and checked for the lifecycle service symbols and direct lifecycle DML patterns; the high-signal writer modules and all matching `UPDATE workers` statements were then read with surrounding context. This expands the earlier targeted scan, but is not a full semantic call graph or proof against reflection, dynamic imports, runtime composition outside this tree, or external/manual callers.

### 16.1 Production source call-site results

- `requestWorkerFailover`: the only production-source occurrence is its exported definition in `src/services/worker-failover.ts`. The inspected `src/index.ts`, Telegram webhook/commands and scheduled composition do not import or dispatch it. The direct invocation found is in `test/worker-failover.test.ts`.
- `issueVlessCredential` and `issueNonCommerceVlessCredential`: the exported definitions and internal implementation are in `src/services/active-credential-issuance.ts`. No production-source caller/import was found in the 93-file scan. `src/services/vless-credential-issuance.ts` contains a comment identifying the active issuance service as sole D1 writer, not a call. Direct service calls occur in tests, including `test/active-credential-issuance.test.ts` and `test/commerce-provisioning-intake.test.ts`.
- `startOrderProvisioning`: the exported function is in `src/services/order-operator-transitions.ts`; no caller/import was found elsewhere in production source. Its inspected D1 transition advances an eligible Order from paid to provisioning; it does not activate the final Subscription/Assignment/Credential tuple.
- `src/services/commerce-provisioning-job-runner.ts` remains a job claim/retry/completion and active-tuple verification path, not a discovered final activation caller.
- The source-wide scan did not discover a production composition path from Telegram, HTTP entrypoint or scheduled dispatch to these exported failover, Credential issuance or order-provisioning functions. This is a repository-source finding, not a guarantee that no out-of-repository/manual invocation exists.

### 16.2 Worker health versus infrastructure writes

- All production-source `UPDATE workers` statements found in this scan are in Worker resource provisioning/reconciliation, deployment/reconciliation and version upload/reconciliation modules. The inspected assignments update `infrastructure_state`, Cloudflare resource/deployment/version identifiers, infrastructure timestamps and related metadata; they do not update Worker health `status`.
- No production-source `UPDATE workers SET status` health transition was located in the 93-file scan.
- `test/worker-failover.test.ts` does directly change Worker health status to `disabled` during fixture setup and to `unhealthy` in a replay test. These are test mutations, not a production health writer.
- Therefore the exact application-side Worker health writer and its caller remain unlocated. The existing migration health trigger remains a separate database-side Assignment consequence and does not identify the application command that changes Worker health.

### 16.3 Quota exhaustion and test-only writers

- Migration `0001_initial_schema.sql` defines the validated usage-batch trigger path that updates Subscription usage/reservation and can transition Subscription status to `exhausted`; migration `0009_quota_unified_reservation_v3.sql` replaces/refines the stream path and also defines `trg_quota_do_settlement_apply` for authoritative Grant settlement. The v3 stream usage trigger and Grant-settlement trigger are D1 side effects; no Gate-aware application handoff was found in the inspected ingestion/projection source.
- These accounting triggers must remain distinct from Admission Gate closure, Grant settlement evidence and Coordinator capacity release. A Subscription becoming `exhausted` by trigger does not itself demonstrate that its Admission Gate has been closed or that existing connections have been handled.
- The repository tree contains 171 files under `test/` with TypeScript/JavaScript/SQL extensions. This pass re-read the lifecycle-focused tests `worker-failover`, `active-credential-issuance`, `vless-credential-issuance`, `order-operator-transitions`, `subscription-operator-transitions`, `commerce-provisioning-intake`, `production-migration`, `d1-schema`, `data-plane-usage-ingestion` and `worker-infrastructure-terminal-state`, plus the two SQL migration fixtures. It confirms test-only direct mutations such as Worker status changes, manual Subscription activation and seeded lifecycle/projection rows. It does not yet enumerate every SQL statement or helper-generated mutation across all 171 test files.

### 16.4 Updated Stage 0 status

Completed in this pass:
- Enumerated and fetched all 93 production source files at the recorded PR head.
- Checked the specified exported lifecycle symbols across the source tree and found no other production-source call sites for the failover decision, Credential issuance or Order provisioning functions.
- Re-read every production `UPDATE workers` occurrence found by the scan and separated infrastructure metadata updates from health status.
- Reconfirmed the two principal D1 quota exhaustion trigger families and the absence of an observed Gate-aware application handoff in the inspected paths.
- Re-read a focused set of lifecycle tests and recorded the test-only direct mutation examples above.

Still open; Stage 0 is **not complete**:
- Exact application-side Worker health status writer and its caller.
- Final production commerce activation caller and any out-of-tree/manual dispatch path.
- Full semantic import/callback graph, including dynamic or indirect dispatch and external callers.
- Complete SQL/fixture/helper mutation inventory across all 171 test files, with each mutation mapped to the invariant it tests.
- Complete per-writer matrix covering lifecycle columns, direct versus trigger effects, CAS/generation and admission-revision guards, Gate barrier, readback, idempotency, uncertain-outcome recovery and tests.
- Cause-specific existing-connection behavior and unresolved numeric Grant policy remain separate open product decisions; this audit does not decide them.

Documentation only. No runtime, SQL/DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.



## 17. Lifecycle-focused test-to-invariant map and trigger precision (2026-12-26)

A focused read of eight lifecycle-related test files and the relevant production services/migrations was completed at `0d392febb52d424ea0c34573b6c0788238fddbda`. The repository tree contains 171 files under `test/` with TypeScript/JavaScript/SQL extensions (including helper and fixture files); this section maps the principal lifecycle tests, not every test file.

### 17.1 Production database trigger versus application health writer

The exact database-side Worker health propagation is now confirmed in migration `0001_initial_schema.sql`, trigger `trg_worker_terminal_health_fails_assignments` (lines 2387–2403):
- On a Worker status change to `unhealthy`, `disabled` or `deleted`, it marks that Worker's Assignments in `provisioning`, `active` or `draining` as `failed` and assigns a cause-specific failure code.
- This is a SQLite trigger consequence, not the application service/caller that updates `workers.status`.
- The source-wide scan still found no production TypeScript/JavaScript `UPDATE workers SET status` health writer. The exact application-side command and caller remain unresolved.
- `test/worker-failover.test.ts` explicitly exercises the database trigger by updating Worker status to `unhealthy`; it does not identify the production caller.

This clarifies the prior statement that the health trigger was known but its application-side initiating writer was not: the trigger is confirmed; only its initiating application writer/caller is still unknown.

### 17.2 Focused test-to-invariant map

| Test file | Direct fixture/service activity | Invariant or boundary exercised |
|---|---|---|
| `test/worker-failover.test.ts` | Seeds Worker, Subscription and Assignment; invokes `requestWorkerFailover`; changes Worker status in replay scenario | Failover service behavior, idempotent replay, trigger-driven terminal Assignment failure; test-only invocation |
| `test/active-credential-issuance.test.ts` | Seeds active commerce tuple; invokes both Credential issuance exports; manually fails a source Assignment and seeds target Worker/Assignment | Credential issuance/idempotency and stale lease rejection; manual failover-like setup is fixture SQL, not production Gate coordination |
| `test/order-operator-transitions.test.ts` | Seeds Order and payment facts; invokes `startOrderProvisioning` | Paid-to-provisioning Order transition and retry behavior; not final Subscription activation |
| `test/subscription-operator-transitions.test.ts` | Seeds Order, Subscription, Worker, Assignment and quota lease | Suspension transition path and its D1 preconditions; does not prove a Gate barrier |
| `test/worker-infrastructure-terminal-state.test.ts` | Seeds Worker infrastructure state | Infrastructure terminal-state behavior; not the Worker health `status` application writer |
| `test/data-plane-usage-ingestion.test.ts` | Seeds lifecycle graph and performs many direct/dynamic `quota_leases` mutations | Reporting, revocation, uncertainty, finalization and reservation-release boundaries; fixture mutations must not be read as production application writers |
| `test/commerce-provisioning-intake.test.ts` | Seeds Subscription/Worker state; imports and calls Credential issuance in a test scenario | Intake and service-boundary behavior; direct test invocation does not establish a production commerce caller |
| `test/production-migration.test.ts` | Migration-chain checks | Schema/trigger integration; no direct lifecycle DML match in the inspected test source |

### 17.3 Quota trigger semantics — corrected precision

The inspected migration definitions distinguish three transitions; they must not be conflated:

1. **Legacy usage-batch validation trigger in migration 0001** (`trg_usage_batch_validation_apply`): validated billable usage updates Subscription used/reserved counters and can set Subscription status to `exhausted` when quota is reached.
2. **Grant/DO settlement trigger in migration 0009** (`trg_quota_do_settlement_apply`): inserts the unused-reservation release record, updates Subscription usage/reserved counters, and finalizes the Grant projection in `quota_leases`. Its inspected Subscription UPDATE does **not** itself set Subscription status to `exhausted`. Do not describe this trigger as a Subscription exhaustion writer.
3. **V3 stream usage validation trigger in migration 0009** (`trg_usage_batch_validation_apply`): applies validated stream usage and can set Subscription status to `exhausted` when the quota boundary is reached. The separate `trg_quota_stream_finalization_apply` releases remaining reservation based on a final watermark and updates lease reporting/reservation state; it does not itself set Subscription status to `exhausted`.

These are D1 trigger effects. No Gate-aware application handoff was found in the inspected usage-ingestion/projection path. An exhaustion status update is not evidence that Admission Gate closure, existing-connection handling, Grant settlement or Coordinator slot release has occurred.

### 17.4 Remaining Stage 0 gaps

- Exact application-side Worker health `status` writer and its caller.
- Complete final commerce activation caller chain.
- Full semantic caller graph for failover, Credential issuance and provisioning, including indirect/dynamic/external dispatch.
- Exhaustive SQL and helper-generated fixture mutation inventory across all 171 test files.
- Per-writer CAS/generation, admission-revision, Gate barrier, readback, idempotency, unknown-outcome recovery and test matrix.

Stage 0 remains **partial**. This section is documentation-only; no runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.


## 18. Follow-up test-fixture boundary audit (2026-12-26; PR head `f8b9b6ecec9eae0844ee8439a333a3da25fdc546`)

A further focused read examined the lifecycle-sensitive portions of `test/commerce-provisioning-intake.test.ts`, `test/active-credential-issuance.test.ts`, `test/worker-failover.test.ts`, `test/subscription-operator-transitions.test.ts`, `test/data-plane-usage-ingestion.test.ts`, `test/worker-infrastructure-terminal-state.test.ts`, `test/order-operator-transitions.test.ts` and `test/relay-admission-orchestrator.test.ts`.

### Confirmed fixture behavior

- **Commerce provisioning fixture is not an end-to-end activation proof.** In `test/commerce-provisioning-intake.test.ts`, helper `prepareJob` directly changes its seeded Subscription from `pending_provision` to `active`, then inserts an already-active Worker Assignment before it claims the provisioning job. The job runner is therefore tested against a preconstructed active tuple; this fixture does not test or identify a production caller that performs final Subscription/Assignment activation.
- **Credential failover scenario is manually assembled.** In `test/active-credential-issuance.test.ts`, the failover-rotation test directly fails the old Assignment and inserts the next Worker and already-active Assignment in a test D1 batch, then calls the Credential issuance service. This tests Credential rotation against a changed active binding, not production failover orchestration or Gate serialization.
- **Worker health trigger test is deliberately a database-trigger exercise.** In `test/worker-failover.test.ts`, a test directly updates Worker health status to `unhealthy` after the failover replay assertions. This demonstrates the SQLite trigger consequence; it does not supply the missing production health-status writer/caller.
- **Usage ingestion fixtures mutate the D1 lease projection directly.** In `test/data-plane-usage-ingestion.test.ts`, tests directly set `quota_leases.status='revoked'` and `closed_at` before submitting reports at or around closure boundaries. Those fixture operations establish reporting acceptance semantics for already-closed projections; they are not Quota Ledger Grant settlement or production Gate closure.
- **Suspension and order tests remain service-boundary tests.** Their seeded lifecycle graphs and invoked service paths validate the transitions they call, but do not reveal an unobserved external dispatcher or establish the complete production caller chain.

### Updated interpretation

The focused fixtures reinforce an important coverage limit: several tests intentionally construct the post-transition state needed by the unit under test. Passing those tests must not be interpreted as evidence that the upstream production transition, Gate barrier, admission-revision CAS, or cross-DO recovery path is implemented.

This pass adds exact fixture semantics but does **not** complete the 171-file test inventory. The remaining work is to classify the other test files and shared helpers for direct SQL, generated SQL, helper-mediated mutations and the specific production invariant each test actually exercises. Stage 0 remains **partial**. Documentation only; no runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge.


## 19. Follow-up Durable Object and quota-provisioning test boundary audit (2026-12-26; PR head `7f6da07768b9ef6433ac8a909d8dda135868b3c3`)

A second focused test batch inspected `connection-coordinator-do.test.ts`, `worker-native-quota-ledger-do.test.ts`, `quota-ledger-provisioning.test.ts`, `relay-terminal-orchestrator.test.ts`, `connection-admission-saga.test.ts`, `data-plane-source-lifecycle.test.ts`, `worker-native-vless.test.ts` and `vless-credential-runtime.test.ts`.

### Confirmed test classifications

- **Quota Ledger DO storage-corruption tests:** `worker-native-quota-ledger-do.test.ts` directly mutates the Durable Object's own SQLite storage to synthesize a legacy multi-open-Grant state, forged outbox event type, or orphan Grant. These are intentional adversarial/corruption fixtures for DO structural validation and close-session uncertainty behavior. They are not D1 `quota_leases` writers and not production service commands.
- **Quota Ledger provisioning test:** `quota-ledger-provisioning.test.ts` directly seeds the commerce graph, including a Subscription row, then invokes `provisionQuotaLedger` and verifies the deterministic DO/registry state. This tests ledger bootstrap/provisioning, not connection Session/Grant admission and not final Subscription/Assignment activation.
- **Connection Coordinator / Relay tests:** the inspected Coordinator DO, admission saga and terminal orchestrator tests exercise their service/DO interfaces; no direct D1 lifecycle-table SQL mutation was found by the targeted SQL-pattern scan in these files. Absence of such a match is limited to the inspected files and patterns.
- **Data Plane source lifecycle test:** `data-plane-source-lifecycle.test.ts` seeds Cloudflare Account and Worker rows to exercise report-source key lifecycle. Those fixtures do not establish a customer Credential or Subscription lifecycle writer.
- **Native VLESS and Credential runtime tests:** the inspected files focus on runtime authentication/configuration behavior and showed no direct D1 lifecycle-table SQL mutation in the targeted scan.

### Authority boundary reinforced

The tests intentionally exercise distinct persistence domains:
1. D1 commerce and `quota_leases` projection fixtures;
2. Quota Ledger Durable Object's private SQLite state;
3. Connection Coordinator and Relay orchestration interfaces; and
4. Data Plane report-source key state.

A direct mutation in one domain is not evidence that another authority has performed its transition. In particular, DO storage corruption fixtures do not model a D1 Gate barrier, and a quota-ledger provisioning success does not imply a Session or Grant has been created.

This is a second focused batch, **not** an exhaustive scan of all 171 test files. The full helper-generated SQL inventory and per-test invariant matrix remain open. Stage 0 remains **partial**. Documentation only; no runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge.


## 20. Third focused test-boundary audit: infrastructure, quota outbox and Relay models (2026-12-26; PR head 7f87dd2bfb2bb1e7de6e280fd5b058805bd86220)

A further focused pass read the infrastructure/deployment tests, operator/outbox tests, and the in-memory Coordinator, Quota Ledger and Relay model tests. This is a bounded test pass, not a complete scan of all 171 test files.

### 20.1 Worker infrastructure tests are not health-status writers

- The inspected deployment, version-upload, resource-provisioning and reconciliation tests (cloudflare-worker-deployment.test.ts, cloudflare-worker-deployment-reconciliation.test.ts, cloudflare-worker-version-upload.test.ts, cloudflare-worker-version-reconciliation.test.ts, cloudflare-worker-resource-provisioning.test.ts, cloudflare-worker-resource-reconciliation.test.ts) seed Workers and exercise infrastructure_state, deployment/version identities and infrastructure reconciliation outcomes.
- The inspected API tests (cloudflare-worker-deployment-api.test.ts, cloudflare-worker-version-api.test.ts, cloudflare-worker-infrastructure-api.test.ts, cloudflare-workers-api.test.ts) showed no direct D1 lifecycle-table mutation in the targeted scan.
- The infrastructure operations, reconciliation-scheduler and terminal-state tests likewise focus on infrastructure operations/state. The targeted scan did not identify a production health workers.status writer or final Subscription activation writer in this group.
- Therefore infrastructure transitions such as resource_ready, version_ready, deployment_pending or outcome_unknown must not be conflated with Worker health status or Assignment/Subscription lifecycle transitions.

### 20.2 Operator and failover-notification tests

- order-operator-transitions.test.ts exercises the paid-to-provisioning Order transition and its retry behavior; it does not demonstrate final Subscription activation.
- subscription-operator-transitions.test.ts seeds the Subscription/Worker/Assignment/quota-lease graph and tests the suspension service boundary. The fixture graph does not establish a Gate barrier or the complete external caller chain.
- worker-failover-notification-dispatcher.test.ts, worker-failover-notification-recipients.test.ts and worker-failover-outbox.test.ts exercise notification outbox dispatch, retry and recipient authorization. They are not the Worker health writer or the failover Assignment transition itself.
- These tests add coverage for their named service boundaries, not proof of an upstream dispatcher that serializes lifecycle changes through Admission Gate.

### 20.3 Quota outbox tests and the preconstructed active tuple

- quota-ledger-outbox-dispatcher.test.ts, quota-outbox-claim-cleanup.test.ts and quota-outbox-scheduler.test.ts seed an already-active Subscription; the relevant Grant-projection scenarios also seed an already-active Worker Assignment.
- Those tests then call Quota Ledger provisioning and DO Session/Grant methods, and exercise D1 outbox projection, acknowledgement, final settlement and reservation-release behavior.
- The scheduler settlement test verifies projected usage, released reservation and settlement records after a DO Grant settlement. It does not create the initial Subscription/Assignment active tuple through a production commerce activation caller, and it does not exercise Admission Gate ticket/barrier serialization.
- quota-ledger-outbox-dispatcher.test.ts and quota-outbox-scheduler.test.ts therefore provide useful projection/reconciliation evidence, but must not be counted as tests of Gate-mediated admission or final commerce activation.

### 20.4 Model and Relay tests are separate from the persistent Gate boundary

- connection-coordinator-model.test.ts and worker-native-quota-ledger-model.test.ts exercise in-memory state models, including Coordinator abort evidence and Quota Ledger Session/Grant transitions. They do not prove D1 writer coverage or a durable per-Subscription Admission Gate.
- relay-admission-orchestrator.test.ts and prepare-and-admit-vless-relay.test.ts exercise the admission/Relay orchestration interfaces with in-memory Coordinator and Ledger doubles; relay-io-drain-evidence.test.ts exercises bridge drain evidence. These tests are valuable for local protocol behavior, but they do not prove the production Gate DO, internal service-identity authorization, D1 lifecycle CAS/revision fencing or cross-DO unknown-outcome recovery.
- quota-outbox-claim-cleanup.test.ts verifies that a committed dispatch result remains acknowledged when claim cleanup fails; that is an outbox recovery invariant, not a Gate ticket recovery test.

### Updated bounded conclusion

This pass expands the focused test map and confirms more examples where tests intentionally seed an already-active lifecycle tuple or use in-memory models. It does not identify the missing production Worker health-status caller or final commerce activation caller. It also does not close the full helper-generated SQL inventory or the per-writer CAS/revision/Gate/readback/idempotency/recovery matrix. Stage 0 remains **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.


## 21. Focused production D1 lifecycle-writer trace (2026-12-26; inspected source paths)

This section records direct production-service SQL paths found in the focused source inspection. It does not claim that all 93 source files or dynamic/external callers have been exhaustively proven.

### 21.1 Worker failover performs Assignment lifecycle changes

- `src/services/worker-failover.ts` inserts a replacement `worker_assignments` row with status `provisioning`, inserts capacity reservations, conditionally changes the source Assignment from `active`/`draining` to `failed`, and changes the replacement Assignment from `provisioning` to `active` in the same D1 batch.
- The inspected function reads the Worker health status to evaluate candidate eligibility; this path does not itself update `workers.status` and does not update `subscriptions.status`.
- This is a concrete production Assignment lifecycle writer and therefore must be integrated with the approved per-Subscription Gate barrier and revision/fencing protocol before implementation is considered ready. Its current tests demonstrate failover selection/transition behavior but do not demonstrate Admission Gate serialization.

### 21.2 Suspension is a direct multi-table lifecycle writer

- `src/services/subscription-operator-transitions.ts` revokes the Subscription's `provisioning`/`active`/`draining` Assignments, revokes active `quota_leases`, revokes active `subscription_credentials`, writes an audit row, and changes Subscription status from `active` to `suspended` in one D1 batch.
- The inspected service performs a permission check and checks current Subscription status, but no Admission Gate close/ticket-drain barrier is present in this service path.
- Under approved G4/G6, this writer must first close the Gate, resolve all prior admission tickets and block on uncertain outcomes; its D1 lifecycle mutation must be guarded/read back. Revoking a D1 quota_lease projection is not, by itself, authoritative Quota Ledger Grant settlement or Connection Coordinator slot release.

### 21.3 Commerce provisioning remains split across intake, external orchestration and completion verification

- `src/services/commerce-provisioning-intake.ts` creates Subscription rows only in `pending_provision`, creates provisioning jobs and advances the Order from `paid` to `provisioning`. It does not set Subscription `active`.
- `src/services/commerce-provisioning-job-runner.ts` marks a job `completed` only when it can read an already-active Subscription, an active Worker Assignment and an active matching credential. Its completion query verifies the active tuple; it does not create that tuple or activate the Subscription.
- In the inspected production source paths, no final commerce caller that changes Subscription from `pending_provision` to `active` was identified. The actual upstream caller may be indirect, dynamically dispatched, external or outside the inspected path set; that possibility remains unresolved rather than disproven.

### 21.4 D1 quota projection is not the authoritative DO lifecycle

- `src/services/quota-ledger-outbox-projection.ts` projects `session.admitted`/`grant.issued` into `quota_leases`, records uncertain reporting state, and revokes a quota-lease projection for the corresponding terminal event, guarded by inbox identity/hash and outbox claim ownership.
- Grant settlement is projected into `quota_grant_settlements`; the D1 projection and migration triggers update accounting/projection state. These are not direct commands to close a Connection Coordinator slot, and a D1 lease status change is not independent proof of a terminal Grant settlement.
- `src/services/active-credential-issuance.ts` and `src/services/active-credential-resolver.ts` primarily read and validate the active Subscription/Assignment/Worker/credential tuple in the inspected SQL paths; no lifecycle activation writer was found there.

### 21.5 Worker health writer remains unidentified

- The inspected production services that mutate Worker records for Cloudflare resource provisioning, version upload, deployment and reconciliation update `infrastructure_state` and deployment/version metadata; they are not evidence of a Worker health `status` writer.
- `worker-failover.ts` reads Worker health for candidate eligibility but does not update it. In the inspected `src` service paths, no direct `UPDATE workers SET status = ...` health writer was identified.
- Tests that manually set Worker health to `disabled`/`unhealthy` remain test setup or post-transition assertions, not proof of the production caller. The exact health writer and its caller/dispatcher remain unresolved.

### Updated Stage 0 finding

The focused source trace has now identified concrete Assignment lifecycle writes in Worker failover and concrete multi-table lifecycle writes in Subscription suspension, while leaving the final commerce activation caller and Worker health-status writer unresolved. These paths expose specific future Gate integration requirements; they do not authorize or constitute Gate implementation. The full dynamic/external caller graph, complete fixture/helper SQL inventory, and per-writer CAS/revision/readback/idempotency/unknown-outcome matrix remain open. Stage 0 remains **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.


## 22. Fourth focused fixture audit: bootstrap, schema, source enrollment and usage-ingestion fixtures (2026-12-26)

This pass inspected admin/bootstrap, account registration, D1 schema/migration, Worker identity immutability, Data Plane source enrollment/lifecycle and the large usage-ingestion test file. It is still a focused batch, not a complete scan of all 171 test files or every helper-generated statement.

### 22.1 Bootstrap, registration and migration tests

- `admin-bootstrap-migration.test.ts`, `admin-bootstrap-webhook.test.ts`, `cloudflare-account-registration.test.ts`, `d1-schema.test.ts`, `d1.test.ts` and `production-migration.test.ts` did not expose direct SQL writes to the inspected Worker/Subscription/Assignment/Credential/Quota Lease lifecycle tables in the focused scan. Their scope is bootstrap authorization, account registration, schema contracts and migration behavior.

### 22.2 Worker identity immutability tests

- `worker-cloudflare-resource-identity-immutability.test.ts` directly inserts Worker fixtures and attempts to set/change/clear `cloudflare_worker_id`; it tests identity immutability, not Worker health `status` transitions.
- `worker-infrastructure-remote-operation-identity-immutability.test.ts` seeds a Worker fixture and tests remote operation identity immutability; it does not demonstrate a health-status writer.
- `data-plane-source-enrollment-e2e.test.ts` and `data-plane-source-lifecycle.test.ts` seed active Worker rows for Data Plane source enrollment/key lifecycle. Those fixtures do not establish an upstream Worker health transition caller.

### 22.3 Usage-ingestion tests deliberately construct and mutate quota projections

- `data-plane-usage-ingestion.test.ts` creates a pre-existing Subscription, active Worker, active Assignment and `quota_leases` fixture before submitting reports. It directly revokes leases in numerous boundary/negative tests to simulate already-closed or revoked projection states.
- The same file tests immutability triggers and rejection of forged Grant identity, closure time, reporting-state and reservation-release mutations. These direct statements are test setup/adversarial attempts, not production Grant settlement commands and not evidence that local report ingestion can authoritatively settle a DO Grant.
- The repeated lease revocation fixture must remain classified separately from production `quota-ledger-outbox-projection.ts` and the Quota Ledger DO authority. Test fixture setup cannot be counted as Gate lifecycle writer coverage.
- `quota-ledger-provisioning.test.ts` seeds an already-active Subscription before calling the deterministic Quota Ledger provisioning path; it does not test final commerce activation or connection Session/Grant admission.

### Updated bounded test conclusion

This batch adds more explicit classifications for identity fixtures, source enrollment fixtures and direct quota projection setup. It does not resolve the missing Worker health writer or final commerce activation caller. Remaining test/helper inventory and full per-writer Gate/CAS/revision/readback/replay/fencing/unknown-outcome matrix remain open. Stage 0 remains **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.


## 23. Fifth focused fixture audit: failover, credential resolution and outbox test boundaries (2026-12-26)

This pass inspected 20 targeted test files covering active credential issuance/resolution, commerce intake, operator transitions, failover, outbox dispatch/cleanup/scheduling, Relay orchestration and Quota Ledger DO tests. It is a targeted lifecycle-related batch, not yet a complete inventory of all test files or generated helper SQL.

### 23.1 Failover and credential tests

- `active-credential-issuance.test.ts` seeds an active commerce tuple. Its failover-rotation test directly changes the old Assignment to `failed`, inserts a replacement Worker and an already-active failover Assignment in a test D1 batch, then exercises credential issuance. This validates credential issuance against a changed binding; it does not exercise production failover orchestration, Gate close/drain, revision fencing or cross-DO recovery.
- `active-credential-resolver.test.ts` seeds an active tuple and directly marks an Assignment failed in a negative/stale-binding scenario. Other direct Worker updates in this file concern endpoint/service metadata, not Worker health. These are resolver fixtures, not the production health writer.
- `worker-failover.test.ts` begins by disabling existing Worker rows as test isolation, seeds candidate Workers/Subscription/Assignment, exercises the failover service, then directly marks a Worker `unhealthy` near the end of the test to exercise the migration trigger consequence. That final direct health mutation is not evidence of the missing production application-side health writer. The production failover service's Assignment writes remain separately documented in §21.
- `worker-failover-outbox.test.ts`, `worker-failover-notification-dispatcher.test.ts` and `worker-failover-notification-recipients.test.ts` seed notification/outbox context or test dispatch/recipient authorization; they do not establish the upstream health-state writer or Gate lifecycle barrier.

### 23.2 Commerce and operator fixtures

- `commerce-provisioning-intake.test.ts` helper `prepareJob` directly constructs an already-active Subscription/Worker/Assignment tuple before the provisioning job runner is exercised. This remains a test-fixture boundary, not the production final activation caller.
- `subscription-operator-transitions.test.ts` seeds the Subscription, Worker, Assignment, quota lease and Credential graph, then exercises the operator transition service. It validates that service boundary but does not demonstrate Gate barrier integration or authoritative DO Grant/Coordinator settlement.
- `order-operator-transitions.test.ts` tests the Order operator boundary; the inspected test does not directly write the targeted lifecycle tables. It does not identify the final Subscription activation caller.

### 23.3 Outbox, Relay and DO tests

- `quota-ledger-outbox-dispatcher.test.ts` and `quota-outbox-scheduler.test.ts` seed already-active Subscription/Assignment context and test outbox dispatch/scheduling. `quota-outbox-claim-cleanup.test.ts` seeds Subscription context for claim cleanup. These do not independently prove a production activation writer or a Gate admission ticket lifecycle.
- `connection-admission-saga.test.ts`, `connection-coordinator-do.test.ts`, `connection-coordinator-model.test.ts`, `relay-admission-orchestrator.test.ts`, `relay-terminal-orchestrator.test.ts` and `prepare-and-admit-vless-relay.test.ts` exercise saga/model/orchestrator behavior. The inspected files do not directly mutate the targeted D1 lifecycle tables; their in-memory/double boundaries are not proof of durable Admission Gate, service-identity authorization, D1 revision CAS or cross-DO unknown-outcome recovery.
- `worker-native-quota-ledger-do.test.ts` operates on the Quota Ledger DO test boundary; its direct private-DO SQLite mutations remain distinct from D1 commerce lifecycle writers and from production Gate commands.

### Updated bounded conclusion

This fifth batch further confirms that several apparently lifecycle-heavy tests construct post-transition tuples or directly synthesize a state for a narrow downstream behavior. Such tests must not be counted as coverage of the production upstream caller, Gate barrier, revision CAS, durable readback or uncertain cross-DO recovery. The exact application-side Worker health writer and final commerce Subscription activation caller remain unidentified in the inspected paths. The full remaining test/helper inventory and complete writer-to-test coverage matrix remain open. Stage 0 is still **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.


## 24. Sixth focused fixture audit: Worker infrastructure, Data Plane keys and customer-edge tests (2026-12-26)

This pass inspected 36 additional test files, emphasizing Worker infrastructure/deployment/version reconciliation, Data Plane source/key lifecycle, VLESS credential/runtime, wallet/Telegram and customer-edge paths. It is not the final exhaustive review of all 171 files.

### 24.1 Worker infrastructure/deployment tests

- `cloudflare-worker-resource-provisioning.test.ts`, `cloudflare-worker-resource-reconciliation.test.ts`, `cloudflare-worker-deployment-reconciliation.test.ts`, `cloudflare-worker-version-reconciliation.test.ts`, `cloudflare-worker-version-upload.test.ts`, `cloudflare-worker-deployment.test.ts`, `worker-infrastructure-operations.test.ts`, `worker-infrastructure-reconciliation-scheduler.test.ts`, `worker-infrastructure-terminal-state.test.ts` and Worker infrastructure audit/identity tests seed Worker rows and exercise remote resource identity, `infrastructure_state`, deployment/version IDs, reconciliation journals and audit-chain behavior.
- The inspected direct Worker updates in this group target `cloudflare_worker_id`, `infrastructure_state`, deployment/version metadata or other infrastructure identity fields. They do not establish writes to `workers.status` health state. API tests in this batch did not expose direct SQL writes to the targeted lifecycle tables.
- This reinforces the separation between Cloudflare provisioning/deployment metadata and operational Worker health. A successful infrastructure reconciliation test is not evidence that the production health-state writer or Gate health-fan-out path has been found.

### 24.2 Data Plane key custody/source and VLESS credential tests

- `data-plane-key-custody-lifecycle.test.ts` and the inspected source-key registry/provisioning journal/plan tests concern Data Plane signing-key custody, source registration and provisioning state. Worker rows are seeded as source context; these fixtures do not identify a Worker health writer or customer Subscription activation writer.
- `vless-credential-issuance.test.ts`, `vless-credential-runtime.test.ts`, `vless-authentication-runtime.test.ts`, `worker-native-vless.test.ts`, `worker-native-vless-authentication.test.ts` and WebSocket handshake/upgrade tests exercise credential/data-plane runtime boundaries; the inspected files did not directly write the targeted D1 commerce lifecycle tables.
- The VLESS credential tests do not establish the upstream Subscription/Assignment activation caller, nor a durable Admission Gate ticket/Coordinator/Quota Ledger cross-DO transaction.

### 24.3 Wallet, Telegram and remaining API tests in this batch

- Wallet checkout/deposit and Telegram wallet/customer/failover-notification tests in this batch did not directly mutate the targeted Worker, Subscription, Assignment, Credential or `quota_leases` lifecycle tables. They cover wallet/customer/notification boundaries, not final Subscription activation or Worker health writes.
- Data Plane runtime-secret/signing-key API tests inspected in this batch did not directly write those commerce lifecycle tables.

### Updated bounded conclusion

These 36 additional test files further classify infrastructure-state changes, key custody/source lifecycle and customer-edge behavior as distinct from the missing commerce activation and Worker health writer paths. The 171-file test inventory is not yet exhaustive; remaining Data Plane body/ingress edge tests and other helpers still require systematic closure. The production writer/caller graph and per-writer Gate/CAS/revision/readback/replay/fencing/unknown-outcome matrix remain incomplete. Stage 0 remains **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.


## 25. Seventh focused fixture audit: Data Plane usage-ingress and streaming-boundary tests (2026-12-26)

The current PR head tree was enumerated recursively. It contains 167 files matching `test/**/*.test|spec.{ts,tsx,js,jsx,sql}` under the exact filename filter used for this pass; this differs from the earlier broad working count of 171 test files. The counts should not be treated as interchangeable: the current number is a reproducible path-filter count at this commit, while the earlier figure was a broader approximate inventory. This pass fetched and inspected 16 targeted Data Plane usage-ingress/body-stream test files.

### 25.1 Targeted files and lifecycle SQL scan

The inspected files were:

- `data-plane-usage-ingress-worker.test.ts`
- `data-plane-usage-ingress-active-key-without-deadline.test.ts`
- `data-plane-usage-ingress-expiry-vs-cutoff-boundaries.test.ts`
- `data-plane-usage-ingress-inactive-source.test.ts`
- `data-plane-usage-ingress-inclusive-lease-expiry.test.ts`
- `data-plane-usage-ingress-lease-closed-at-boundary.test.ts`
- `data-plane-usage-ingress-missing-lease-key-pin.test.ts`
- `data-plane-usage-ingress-post-expiry-observation.test.ts`
- `data-plane-usage-ingress-reporting-cutoff.test.ts`
- `data-plane-usage-ingress-revoked-key.test.ts`
- `data-plane-usage-ingress-verify-only-deadline.test.ts`
- `data-plane-usage-body-stream-failure-after-complete-json.test.ts`
- `data-plane-usage-body-stream-timeout-after-complete-json.test.ts`
- `data-plane-usage-body-stream-timeout-after-partial-chunk.test.ts`
- `data-plane-usage-body-stream-read-failure.test.ts`
- `data-plane-usage-total-deadline-across-empty-chunks.test.ts`

A focused line scan for direct SQL statements targeting `subscriptions`, `workers`, `worker_assignments`, `subscription_credentials` and `quota_leases`, plus selected lifecycle status assignments, returned no matches in these 16 files.

### 25.2 Interpretation and limits

- These files primarily exercise Data Plane report-source authentication, key/lease validity boundaries, stream-body limits, cancellation and timeout/error handling.
- The focused scan did not find direct lifecycle-table SQL mutations in these files. This is a bounded negative finding, not proof that imported helpers or dynamically generated SQL elsewhere cannot affect lifecycle state.
- The large `data-plane-usage-ingress-worker.test.ts` file was included in the same scan; its 1,594 lines produced no matches for the targeted direct-SQL/status patterns. It still requires helper/call-chain review before being called fully audited.
- No new production lifecycle writer, final Subscription activation caller, or Worker health-status caller was identified by this test batch.

### Updated Stage 0 conclusion

The exact recursive tree count for the stated filename filter is 167, not 171. Sixteen additional targeted Data Plane ingress/body-stream files have now had a bounded direct-SQL/status scan. The complete helper-generated SQL inventory, full source caller graph, and per-writer CAS/revision/Gate/readback/idempotency/replay/fencing/unknown-outcome matrix remain incomplete. The Worker health-status writer and final commerce Subscription activation caller remain unresolved. Stage 0 remains **partial**. No runtime, DDL, migration, binding, route, secret, scheduler, Cloudflare resource, deployment, production activation or merge was performed.

## 26. هشتمین ممیزی متمرکز: نویسندگان ضمنی در Triggerهای D1 و تعارض با Admission Gate (2026-12-26)

این پاس پس از ممیزی مسیرهای سرویس، Triggerهای اصلی Schema را بررسی کرد. هدف، جداکردن نویسندهٔ مستقیم TypeScript از تغییر وضعیت ضمنی‌ای بود که SQLite در همان تراکنش اجرا می‌کند. این بررسی هنوز ممیزی کامل تمام 54 migration یا تحلیل اثباتی همهٔ SQLهای پویا و helperها نیست.

### 26.1 Trigger سلامت Worker و شکست خودکار Assignmentها

در `migrations/0001_initial_schema.sql`، Trigger زیر وجود دارد:

- `trg_worker_terminal_health_fails_assignments`
- نوع: `AFTER UPDATE OF status ON workers`
- شرط: تغییر واقعی وضعیت Worker به یکی از `unhealthy`، `disabled` یا `deleted`.
- اثر: همهٔ Assignmentهای همان Worker با وضعیت `provisioning`، `active` یا `draining` را به `failed` تغییر می‌دهد؛ `failure_code` و زمان پایان را نیز ثبت می‌کند.
- Trigger جداگانهٔ terminal Assignment، آزادسازی Capacity Reservationهای واجد شرایط را در همان زنجیره انجام می‌دهد.

در G5 تأییدشده، ترتیب لازم برای هر Subscription متأثر این است: ثبت intent پایدار، بستن Gate همان Subscription، تعیین تکلیف Ticketهای قبلی و توقف روی نتیجهٔ نامعلوم، سپس transition دقیق Assignment. Trigger فعلی این ترتیب را رعایت نمی‌کند: با UPDATE وضعیت Worker، Assignmentها را مستقیماً و به‌صورت fan-out درون D1 تغییر می‌دهد؛ در SQLite Trigger امکان فراخوانی Admission Gate DO یا انتظار برای پاسخ آن وجود ندارد.

**نتیجه:** این Trigger یک مانع معماری قطعی برای Stage 0/آمادگی پیاده‌سازی است. مسیر terminal-health باید در طراحی اجرایی به orchestration پایدار و fan-out مطابق G5 منتقل/بازطراحی شود؛ تغییر مستقیم وضعیت Worker نباید بتواند پیش از Gate barrier، Assignmentهای Subscriptionها را terminal کند. در این پاس هیچ Trigger یا migration تغییر نکرده است.

### 26.2 Trigger مصرف و Exhaustion خودکار Subscription

در همان migration، Trigger `trg_usage_batch_validation_apply` پس از تغییر `usage_batches.integrity_status` از `received` به `validated` این عملیات را انجام می‌دهد:

- افزایش `subscriptions.used_bytes` و اصلاح `reserved_bytes`.
- در صورت رسیدن مصرف تجمعی به `quota_bytes`، تغییر وضعیت Subscription از `active` یا `suspended` به `exhausted` و ثبت `ended_at`.
- به‌روزرسانی Lease مصرف‌شده و در صورت اتمام Grant، تغییر وضعیت همان Lease.
- در صورت Exhaustion شدن Subscription، تغییر وضعیت Leaseهای فعال دیگر آن Subscription به `revoked`.

این Trigger یک نویسندهٔ ضمنی Subscription lifecycle است؛ در نتیجه فهرست نویسندگان فقط به serviceهایی که صریحاً `UPDATE subscriptions` دارند محدود نیست. طبق G2، تغییر وضعیت Subscription یک تغییر authorization-relevant است؛ طبق G4/G6، بستن Gate برای جلوگیری از admission جدید و مدیریت اتصال‌های موجود باید جداگانه و با شواهد معتبر انجام شود. Trigger فعلی هیچ Gate barrier یا revision coordination انجام نمی‌دهد. تغییر وضعیت D1 به `exhausted` و revoke شدن projectionهای `quota_leases` نیز به‌تنهایی Settlement معتبر Grant در Quota Ledger DO یا آزادسازی Coordinator slot محسوب نمی‌شود.

**نتیجه:** مسیر exhaustion فعلی نیز با پروتکل Gate تأییدشده هماهنگ نیست. طراحی اجرایی باید مشخص کند چگونه مصرف معتبر ثبت می‌شود و lifecycle exhaustion فقط پس از barrier لازم اعمال می‌گردد، بدون اینکه گزارش مصرف یا accounting رزرو/مصرف از دست برود. این پاس هیچ رفتار اجرایی یا Trigger را تغییر نداده است.

### 26.3 Guardهای وضعیت Subscription و حدود معنای آن‌ها

بررسی `migrations/0004_subscription_transition_guards.sql` نشان داد:

- `trg_subscriptions_status_transition_guard` گراف مجاز وضعیت را محدود می‌کند؛ از جمله `pending_provision → active/failed`، `active → exhausted/expired/suspended/cancelled` و `suspended → active/exhausted/expired/cancelled`.
- Trigger تعلیق، نبود Assignment زنده، Lease فعال، Credential فعال و Capacity رزروشده را کنترل می‌کند و وجود audit مستدل را لازم می‌داند.
- Trigger فعال‌سازی مجدد از `suspended`، وجود مسیر آماده شامل Assignment فعال، Worker فعال، Lease فعال، Credential فعال و Capacity متعهدشده را کنترل می‌کند.

این Guardها integrity شرط‌های D1 را تقویت می‌کنند، اما جایگزین Admission Gate نیستند: هیچ‌کدام Ticketهای باز را drain نمی‌کنند، revision را هماهنگ نمی‌کنند یا unknown outcome بین D1 و DOها را حل نمی‌کنند. همچنین Guard فعال‌سازی مجدد برای `suspended → active` است و به‌خودی‌خود فراخوان نهایی فعال‌سازی اولیهٔ `pending_provision → active` را اثبات نمی‌کند.

### 26.4 تفکیک وضعیت زیرساخت از سلامت Worker

در Source paths بررسی‌شده، عملیات resource provisioning، version upload، deployment و reconciliation فیلدهای `infrastructure_state`، شناسه‌های Cloudflare و metadata نسخه/Deployment را تغییر می‌دهند. این‌ها نویسندهٔ وضعیت سلامت `workers.status` نیستند. Trigger سلامت بالا فقط اثر پس از تغییر `workers.status` را مشخص می‌کند؛ caller اپلیکیشنی که این تغییر سلامت را آغاز می‌کند، در مسیرهای بررسی‌شده شناسایی نشد.

### 26.5 جمع‌بندی نویسندگان و شکاف‌های باقی‌مانده

| نویسنده/مسیر | اثر lifecycle | شکاف Gate |
|---|---|---|
| `worker-failover.ts` | جایگزینی Assignment و فعال‌سازی Assignment جدید در D1 batch | Gate barrier و revision/fencing پیش از تغییر Assignment در مسیر دیده نشد |
| `subscription-operator-transitions.ts` | revoke کردن Assignment/Credential/Lease projection و تعلیق Subscription | Gate close و drain پیش از D1 batch در مسیر دیده نشد |
| `trg_usage_batch_validation_apply` | Exhaustion Subscription و revoke کردن Lease projectionهای دیگر | Trigger نمی‌تواند Gate را ببندد یا ticketهای قبلی را تعیین تکلیف کند |
| `trg_worker_terminal_health_fails_assignments` | terminal کردن Assignmentهای Worker و شروع زنجیرهٔ release ظرفیت | fan-out فعلی Gate barrier تأییدشدهٔ G5 را دور می‌زند |
| commerce provisioning intake | ایجاد Subscription در وضعیت `pending_provision` و ایجاد job | فراخوان نهایی `pending_provision → active` در مسیرهای بررسی‌شده شناسایی نشد |
| Worker health application writer | تغییر `workers.status` | caller/dispatcher آغازکننده در مسیرهای بررسی‌شده شناسایی نشد |

یافتهٔ منفی دربارهٔ دو caller آخر، محدود به مسیرهای Source و migration بررسی‌شده است؛ نبود آن‌ها در کل سامانه یا در callerهای پویا/خارج از این درخت اثبات نشده است. همین‌طور این ممیزی Triggerها فقط migrationهای `0001`، `0004`، `0014`، `0053` و `0054` را به‌صورت هدفمند بررسی کرده و ادعای ممیزی کامل تمام migrationها را ندارد.

### وضعیت Stage 0

Stage 0 همچنان **partial / incomplete** است. دو Trigger فعلی، نویسندگان ضمنی مهمی هستند که باید پیش از آمادگی پیاده‌سازی با G2/G4/G5/G6 سازگار شوند. caller نهایی سلامت Worker و caller فعال‌سازی اولیهٔ Subscription هنوز unresolved هستند. ماتریس کامل تمام writerها، helperها، migrationها، تست‌ها، CAS/revision، idempotency، readback، replay/fencing و recovery نتیجهٔ نامعلوم همچنان باز است.

این تغییر فقط مستندسازی ممیزی است. هیچ runtime، DDL، migration، binding، route، secret، scheduler، Cloudflare resource، deployment یا production activation انجام نشده است. PR همچنان باید Draft/open/unmerged باقی بماند.

## 27. ممیزی کامل زنجیرهٔ Migrationها و اصلاح دقیق Trigger مصرف (2026-12-26)

### 27.1 دامنه و روش

در این پاس، فهرست درخت Git در Commit `69585a21d0a80212ed1446d4bab77afc7b23a72c` شامل **54 فایل Migration از 0001 تا 0054** بود. هر 54 فایل برای تعریف/حذف Trigger و View و نیز mutation مستقیم جدول‌های lifecycle و projection مرتبط بررسی متنی شدند؛ Triggerهای مؤثر در چند Migration پایه/بازنویسی‌کننده به‌صورت بازهٔ کامل SQL خوانده شدند. این یک sweep کامل در سطح فایل‌های Migration موجود در این Commit است، اما جایگزین اجرای دوبارهٔ زنجیره روی SQLite و استخراج catalog نهایی `sqlite_master` از DB واقعی نیست؛ بنابراین در این سند، وضعیت «تعریف‌شده در زنجیرهٔ Migration» از «فعال بودن اثبات‌شده در DB مستقر» جدا می‌ماند.

### 27.2 اصلاح ضروری دربارهٔ لغو Leaseهای دیگر

گزارش §26.2 به‌درستی تغییر خودکار Subscription به `exhausted` در Trigger نهایی را شناسایی کرده بود، اما دربارهٔ revoke شدن Leaseهای دیگر، باید دقیق‌تر و اصلاح شود:

- در `migrations/0001_initial_schema.sql`، Trigger اولیهٔ `trg_usage_batch_validation_apply` بعد از Exhaustion شدن Subscription، تمام `quota_leases` فعال دیگر همان Subscription را به `revoked` تغییر می‌داد و `remaining_bytes` آن‌ها را صفر می‌کرد.
- در `migrations/0009_quota_unified_reservation_v3.sql`، همین Trigger صریحاً با `DROP TRIGGER IF EXISTS` حذف و با نسخهٔ جدید جایگزین شده است. Comment خود Migration نیز این بازنویسی را «اصلاح نسخهٔ ناامن legacy» می‌نامد.
- نسخهٔ جایگزین فقط برای Lease با `reporting_mode='data_plane_stream'` accounting همان Lease را اعمال می‌کند: `used_bytes)، `reserved_bytes)، `consumed_reported_bytes)، `remaining_bytes)، وضعیت/زمان بسته‌شدن همان Lease و `accounting_applied`. در آن Trigger هیچ UPDATEای برای revoke کردن Leaseهای دیگر وجود ندارد.
- مسیر `quota_do_final` نیز در همین Trigger رد می‌شود و accounting آن باید از مسیر settlement مخصوص Quota DO انجام شود.

**اصلاح نتیجه:** در زنجیرهٔ Migration فعلی، ادعای اینکه Trigger نهایی مصرف، Leaseهای فعال دیگر Subscription را revoke می‌کند نادرست است. این رفتار فقط در تعریف قدیمی `0001` وجود داشته و با `0009` جایگزین شده است. این تصحیح، یافتهٔ مستقل دربارهٔ تغییر خودکار Subscription به `exhausted` را تغییر نمی‌دهد.

### 27.3 Triggerهای فعال/بازنویسی‌شدهٔ مرتبط با accounting و lifecycle

- `trg_quota_do_lease_reserve` و سپس نسخهٔ v3 آن، با INSERT شدن Lease projection رزرو را به `subscriptions.reserved_bytes` اضافه می‌کنند. Migration `0019` نسخهٔ v3 را بازنویسی می‌کند تا `updated_at` با زمان قدیمی Outbox به عقب برنگردد. این‌ها projection/accounting رزرو هستند، نه تغییر Subscription lifecycle status.
- `trg_quota_do_settlement_apply` پس از درج settlement معتبر، مصرف و رزرو Subscription را به‌روزرسانی و همان `quota_lease` را finalized/exhausted می‌کند. این Trigger، projection D1 از رویداد settlement است؛ جایگزین Grant settlement در Quota Ledger DO یا Coordinator slot close نیست و به‌تنهایی مجوز بستن Gate یا مدیریت اتصال موجود را اثبات نمی‌کند.
- `trg_usage_batch_validation_apply` در نسخهٔ نهایی، در مسیر Data Plane Stream می‌تواند با مصرف معتبر، Subscription را `exhausted` کند. این تغییر authorization-relevant است و با G2 باید revision آن تغییر کند؛ اما Trigger نمی‌تواند Gate را ببندد، Ticketهای قبلی را drain کند یا نتیجهٔ نامعلوم بین DO و D1 را حل کند. پس مسیر exhaustion هنوز با G4/G6 نیازمند طراحی هماهنگ است.
- `trg_quota_stream_finalization_apply` رزرو باقی‌مانده را آزاد و Lease را از نظر reporting/reservation نهایی می‌کند، ولی در متن Trigger، Subscription status را تغییر نمی‌دهد.
- Triggerهای terminal Assignment در `0001`، پس از تغییر Assignment به وضعیت terminal، ظرفیت رزروشده را آزاد می‌کنند. Trigger سلامت Worker نیز Assignmentها را مستقیماً failed می‌کند؛ بنابراین زنجیرهٔ health → assignment terminal → capacity release هنوز G5 barrier را دور می‌زند.
- Guardهای `0004` برای گراف مجاز وضعیت Subscription و پیش‌شرط‌های suspend/reactivation، Guardهای `0008`، `0010`، `0011` و `0012` برای immutability/credential issuance، و Triggerهای `0030` تا `0052` برای جلوگیری از حذف/تغییر هویت و الزام evidence در settlement/release/quarantine هستند. این Guardها integrity را enforce می‌کنند، اما خودشان Gate protocol یا caller orchestration نیستند.
- Triggerهای `0024` تا `0028` و `0050` تا `0052` عمدتاً lifecycle کلید/منبع Data Plane، provisioning journal و نگهداری evidence را کنترل می‌کنند؛ در sweep، writer مستقیم دیگری برای `workers.status`، `subscriptions.status` یا Assignment lifecycle در آن‌ها شناسایی نشد.

### 27.4 طبقه‌بندی sweep تمام 54 Migration

| بازه/فایل | نتیجهٔ ممیزی |
|---|---|
| `0001` | Triggerهای پایهٔ capacity/assignment و worker health؛ Trigger مصرف legacy که بعداً در `0009` جایگزین می‌شود |
| `0002–0008` | seed/role/admin/usage identity؛ Triggerهای guard و immutability، بدون نویسندهٔ اضافی lifecycle در sweep |
| `0009` | بازنویسی quota/usage accounting؛ reserve، DO settlement، stream validation و finalization |
| `0010–0013` | credential lookup/issuance guards و endpoint metadata؛ بدون status writer اضافی |
| `0014–0015` | Worker infrastructure operation/audit integrity؛ metadata زیرساخت، نه health status |
| `0016–0023` | reporting cutoff، Quota Ledger registry/outbox/scheduler، conflict/quarantine و بازنویسی reserve projection |
| `0024–0028` | Data Plane source/signing key/challenge/provisioning journal/lease key pins |
| `0029–0049` | chronology، immutability، settlement evidence، reservation release evidence و stream finalization guards |
| `0050–0052` | quarantine evidence retention/storage/source guards |
| `0053–0054` | provisioning job و credential intent state/identity guards؛ ایجاد این Triggerها به‌خودی‌خود caller نهایی Subscription activation را نشان نمی‌دهد |

### 27.5 نتیجه و کارهای باز

Sweep تمام Migrationهای موجود در Commit بررسی‌شده، Triggerهای lifecycle مؤثر اصلی را به دو خانوادهٔ دارای شکاف Gate محدودتر می‌کند:

1. Worker terminal health → Assignment terminal → ظرفیت آزادشده، که به Gate fan-out/barrier مطابق G5 نیاز دارد.
2. Usage Stream validated → Subscription exhausted، که باید با revision و Admission Gate و رفتار اتصال‌های موجود مطابق G2/G4/G6 هماهنگ شود.

DO settlement و stream finalization باید از این دو خانواده تفکیک شوند: آن‌ها شواهد/پروژکشن accounting و reservation هستند و نباید به‌اشتباه با Gate close، Grant settlement authority یا Coordinator slot release یکی گرفته شوند.

هنوز موارد زیر حل نشده‌اند: caller نهایی تغییر `workers.status`، caller نهایی `pending_provision → active`، inventory کامل helperها و SQL پویا، بررسی schema catalog واقعی پس از اعمال تمام Migrationها، writer matrix کامل با CAS/revision و recovery، و تست‌های اثبات‌کنندهٔ Gate barrier/unknown outcome. بنابراین Stage 0 همچنان **partial / incomplete** است.

این پاس فقط مستندسازی است؛ هیچ Migration، Trigger، runtime، DDL، binding، route، secret، scheduler، Cloudflare resource، deployment یا production activation تغییر نکرده است. PR108 باید Draft/open/unmerged باقی بماند.

## 28. ممیزی جست‌وجوی نویسندگان در تمام 93 فایل Source (2026-12-26)

### 28.1 دامنه

در Commit `d31193085283b3ba2c2f3b31d4c8e5f46ca73f64`، درخت Git دقیقاً **93 فایل TypeScript/TSX/JavaScript/JSX زیر `src/`** داشت. تمام 93 مسیر در batchهای کوچک دریافت و برای SQL mutation مستقیم و وضعیت‌های lifecycle جست‌وجو شدند؛ عبارت‌های مستقیم `UPDATE/INSERT/DELETE/REPLACE` روی `workers`، `subscriptions`، `worker_assignments`، `subscription_credentials` و `quota_leases` و الگوهای status مرتبط بررسی شدند. مسیرهای mutation مهم نیز با بازهٔ کامل SQL/کد خوانده شدند. این یک ممیزی کاملِ جست‌وجوی pattern روی 93 فایل است، نه اثبات نبود SQL پویای ساخته‌شده در helperهای خارجی، کد تولیدشده، یا callerهای بیرون از درخت `src/`.

### 28.2 ماتریس یافته‌های مستقیم Source

| جدول/دامنه | نویسندهٔ پیدا‌شده در Source | وضعیت |
|---|---|---|
| `worker_assignments` | `src/services/worker-failover.ts` | مسیر failover، Assignment جایگزین را ایجاد/فعال و Assignment قبلی را failed می‌کند؛ Gate barrier قبل از mutation در مسیر بررسی‌شده وجود ندارد |
| `subscriptions` | `src/services/subscription-operator-transitions.ts` | تعلیق مستقیم active→suspended؛ Gate close/drain در مسیر بررسی‌شده وجود ندارد |
| `subscriptions` | `src/services/commerce-provisioning-intake.ts` | فقط ایجاد Subscription با وضعیت `pending_provision`؛ activation نهایی را انجام نمی‌دهد |
| `subscriptions` | `src/services/commerce-provisioning-job-runner.ts` | active Subscription/Assignment/Credential را بررسی می‌کند تا job را complete کند؛ tuple را ایجاد یا Subscription را active نمی‌کند |
| `subscriptions` | `src/services/order-operator-transitions.ts` | Order را به `provisioning` می‌برد؛ نویسندهٔ نهایی Subscription activation نیست |
| `subscriptions` | `src/services/quota-ledger-outbox-projection.ts` | projection رویدادهای Ledger به `quota_leases`؛ Subscription lifecycle status را مستقیماً تغییر نمی‌دهد |
| `quota_leases` | `src/services/quota-ledger-outbox-projection.ts` | درج/به‌روزرسانی projection و وضعیت reporting/reservation؛ authority نهایی Grant همچنان Quota Ledger DO است |
| `subscription_credentials` | `src/services/active-credential-issuance.ts` | صدور/فعال‌سازی Credential؛ تغییر Subscription یا Assignment lifecycle نیست |
| `workers` | Worker infrastructure services/reconciliation | UPDATEهای پیدا‌شده `infrastructure_state`، شناسه‌ها و metadata deployment/version را تغییر می‌دهند؛ در آن‌ها `workers.status` نوشته نمی‌شود |
| `workers.status` | هیچ writer مستقیم در 93 فایل Source پیدا نشد | caller اپلیکیشنی/dispatcher سلامت Worker unresolved است |
| `subscriptions: pending_provision → active` | هیچ writer مستقیم در 93 فایل Source پیدا نشد | caller نهایی activation unresolved است |

### 28.3 تفکیک Worker infrastructure operation از health status

در `cloudflare-worker-resource-provisioning.ts`، `cloudflare-worker-deployment.ts`، `cloudflare-worker-version-upload.ts` و سه مسیر reconciliation متناظر، UPDATEهای `workers` روی ستون‌هایی مانند `infrastructure_state`، `cloudflare_worker_id`، `latest_uploaded_version_id`، `active_version_id`، `active_deployment_id`، `workers_dev_enabled` و timestampهای infrastructure هستند. شرط‌هایی مانند `status IN ('provisioning','active')` در WHERE برای eligibility/read guard استفاده می‌شوند؛ ستون health/status به‌روزرسانی نمی‌شود.

در نتیجه، این Source paths caller گمشدهٔ `workers.status → unhealthy/disabled/deleted` نیستند. `src/index.ts` نیز webhook تلگرام، endpoint challenge، health endpoint و schedulerهای quota/outbox، failover notification و infrastructure reconciliation را dispatch می‌کند؛ در مسیر scheduled آن، dispatcher مشخصی برای Worker health monitoring/writing دیده نشد.

### 28.4 مسیرهای قطعی و مرزهای تست

- Failover، Subscription suspension و usage exhaustion سه خانوادهٔ مستقل‌اند و نباید با یک writer واحد یا با projectionهای quota ادغام شوند.
- تست‌های موجود برای failover، notification، suspension، credential issuance و usage accounting، مرزهای سرویس و fixtureها را پوشش می‌دهند؛ اما از آن‌ها نمی‌توان وجود production health writer، activation caller، Admission Gate ticket drain یا cross-DO unknown-outcome recovery را نتیجه گرفت.
- Trigger سلامت Worker در Migration، Assignmentها را پس از terminal health status failed می‌کند؛ اما در 93 فایل Source آغازکنندهٔ آن UPDATE پیدا نشد. بنابراین فعلاً حتی callerی که باید G5 orchestration را اجرا کند در درخت Source حاضر/قابل‌شناسایی نیست.
- هیچ Source writer برای `pending_provision → active` پیدا نشد؛ تست‌هایی که Subscription active را seed می‌کنند یا job runner که active tuple را می‌خواند، جایگزین caller تولیدی نیستند.

### 28.5 نتیجهٔ Source sweep

در محدودهٔ 93 فایل موجود، دو caller مهم همچنان unresolved هستند: (1) writer/dispatcher تغییر سلامت Worker، و (2) caller نهایی فعال‌سازی اولیهٔ Subscription. دو writer موجود و مستقیم که Gate barrier ندارند نیز روشن‌اند: failover Assignment transition و Subscription suspension. Usage Stream exhaustion نویسندهٔ ضمنی Migration است که به هماهنگی Gate/revision نیاز دارد.

Stage 0 همچنان **partial / incomplete** است. پیش از هر implementation readiness باید callerهای مفقود مشخص یا صریحاً به‌عنوان قابلیت موجود-نیست ثبت شوند، همهٔ lifecycle writerها و triggerها در یک matrix نهایی با revision/CAS، command identity، fencing، readback، idempotency و unknown-outcome recovery قرار گیرند و تست‌های واقعی Gate barrier اضافه شوند.

این پاس فقط مستندسازی است؛ هیچ runtime، DDL، migration، binding، route، secret، scheduler، Cloudflare resource، deployment یا production activation تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.

## 29. ماتریس نهایی وضعیت‌های Subscription و عملیات غایب در Source (2026-12-26)

با تطبیق توابع exportشدهٔ serviceهای lifecycle با Triggerهای Migration و 93 فایل Source، موارد زیر در محدودهٔ درخت فعلی قابل‌اثبات‌اند:

| تغییر وضعیت/عملیات | وضعیت پیاده‌سازی قابل‌مشاهده | پیامد برای Stage D3 |
|---|---|---|
| ایجاد Subscription در `pending_provision` | در commerce provisioning intake وجود دارد | ورودی چرخه مشخص است |
| `pending_provision → active` | writer نهایی در Source شناسایی نشد | activation caller و ترتیب Gate/revision نامشخص |
| `active → suspended` | `suspendSubscription` در operator service وجود دارد | پیش از D1 batch به Gate close/ticket drain نیاز دارد |
| `active/suspended → exhausted` | Trigger نهایی usage stream در Migration 0009 | تغییر authorization-relevant بدون Gate/revision هماهنگ |
| `active → cancelled` | operator function/writer در 93 فایل Source شناسایی نشد | قابلیت cancellation فعلی در Source اثبات نشده؛ نباید فرض شود آماده است |
| `active/suspended → expired` | expiry writer/scheduler در Source شناسایی نشد | زمان‌انقضا و Gate lifecycle caller unresolved |
| `suspended → active` | Migration 0004 Guard و پیش‌شرط tuple آماده را تعریف می‌کند؛ caller تولیدی در Source شناسایی نشد | Guard دیتابیس به‌تنهایی مسیر reactivation/Gate orchestration نیست |
| Worker health → terminal | Trigger در Migration 0001 اثر را تعریف می‌کند؛ Source writer/caller شناسایی نشد | G5 orchestration هنوز فاقد caller قابل‌ردیابی است |
| Assignment failover | `requestWorkerFailover` در Source وجود دارد | Gate barrier per Subscription قبل از transition لازم است |
| Assignment terminal → capacity release | Trigger در Migration 0001 زنجیرهٔ release را اجرا می‌کند | باید پس از barrier و terminal evidence معتبر باقی بماند |

### تفسیر

این جدول بین «وضعیت مجاز در CHECK/transition guard»، «اثر خودکار Trigger»، و «وجود caller اجرایی در Source» فرق می‌گذارد. اینکه Schema وضعیت `cancelled` یا `expired` را می‌شناسد، اثبات نمی‌کند عملیات کاربری/زمان‌بندی آن پیاده‌سازی شده است. همین‌طور شرط‌های `active` در queryهای read-side یا test fixtureهایی که tuple فعال می‌سازند، اثبات activation writer نیستند.

برای ادامهٔ Stage D3، ابتدا باید تصمیم معماری/محصولی دربارهٔ عملیات غایب (activation، cancellation، expiry، reactivation و health ingestion) از روی نیاز واقعی پروژه گرفته شود؛ سپس callerهای مصوب باید به Gate protocol متصل شوند. این سند هیچ‌کدام از این عملیات را به‌صورت ضمنی تصویب یا پیاده‌سازی نمی‌کند.

Stage 0 همچنان **partial / incomplete** است. PR108 باز و Draft باقی می‌ماند و این ممیزی هیچ مجوزی برای DDL، runtime implementation، resource mutation یا production deployment ایجاد نمی‌کند.


## 30. ممیزی هدفمند تست‌های failover، تعلیق و بازیابی Outbox (2026-12-26)

### 30.1 تست‌های Worker failover

در `test/worker-failover.test.ts` سناریوهای زیر مستقیماً بررسی می‌شوند:

- شواهد سلامت مقصد کهنه باشد، نتیجه `no_candidate` می‌شود و Assignment فعال قبلی دست‌نخورده می‌ماند؛ رویداد no-candidate نیز در Outbox ثبت می‌شود.
- ظرفیت عملیاتی مقصد نامعلوم باشد، failover با حالت fail-closed رد می‌شود.
- failover موفق، Assignment قدیمی را `failed` و Assignment جایگزین را `active` می‌کند؛ ظرفیت measured از Pool قدیمی آزاد و در Pool جدید رزرو می‌شود و ظرفیت commitment نیز از Pool قدیمی آزاد و در Pool جدید commit می‌شود.
- replay همان درخواست، `already_processed` می‌دهد؛ حتی وقتی Assignment جدید بعداً از وضعیت فعال خارج شده باشد، replay نتیجهٔ تصمیم قبلی را حفظ می‌کند.

این تست‌ها صحت منطق ظرفیت، سلامت مقصد، D1 batch و idempotency تصمیم failover را در مرز Service اثبات می‌کنند. اما هیچ‌یک Gate اختصاصی Subscription، Ticket، بستن Gate، drain کردن Ticketهای قبلی، revision fencing، احراز هویت RPC بین DOها یا بازیابی نتیجهٔ نامعلوم میان Gate/Coordinator/Quota Ledger را اجرا نمی‌کند. Fixture نیز با INSERT/UPDATE مستقیم D1 ساخته می‌شود؛ بنابراین این تست‌ها شاهد اجرای barrier مصوب G1 تا G7 نیستند.

### 30.2 تست‌های تعلیق Subscription

در `test/subscription-operator-transitions.test.ts` دو رفتار مشخص پوشش داده می‌شود:

- actor فاقد مجوز فعال، رد می‌شود و وضعیت Subscription همچنان `active` باقی می‌ماند.
- تعلیق مجاز، در یک D1 batch وضعیت Subscription را `suspended`، Assignment و Credential را `revoked` و quota lease projection را `revoked` می‌کند؛ audit شامل actor و reason ثبت می‌شود و replay همان idempotency key نتیجهٔ `already_suspended` می‌دهد. استفادهٔ مجدد از همان کلید با reason متفاوت، conflict می‌دهد و audit تکراری ایجاد نمی‌کند.

**یافتهٔ مهم دربارهٔ authority سهمیه:** همین تست صریحاً پس از تعلیق انتظار دارد `subscriptions.reserved_bytes = 400`، `quota_leases.remaining_bytes = 400` و `quota_leases.reservation_held_bytes = 400` باقی بمانند، با اینکه وضعیت projection Lease برابر `revoked` شده است. بنابراین تست موجود خودش تأیید می‌کند که revoke شدن D1 projection نه Grant را settle می‌کند و نه رزرو را آزاد می‌کند. این با G6 سازگار است و نباید در پیاده‌سازی آینده، وضعیت `revoked` این projection به‌عنوان terminal evidence یا مجوز release تفسیر شود.

با وجود پوشش permission، atomic D1 transition، audit و idempotency، تست هیچ Gate close/ticket drain یا readback از DOها را اجرا نمی‌کند؛ در نتیجه شکاف G4/G6 همچنان واقعی است.

### 30.3 تست‌های Worker failover notification Outbox

در `test/worker-failover-outbox.test.ts` موارد زیر تست شده‌اند: claim و acknowledge پس از تحویل موفق، retry با backoff محدود، idle ماندن پیش از موعد retry، reclaim کردن processing lease منقضی با lock token جدید، و انتقال به dead-letter پس از سقف تلاش.

این پوشش، بازیابی و fencing مربوط به **اعلان تلگرام/Outbox** است؛ نه lifecycle orchestration مربوط به Assignment، Gate ticket، Grant settlement یا Coordinator slot. موفقیت retry اعلان را نباید evidence موفقیت یا تکمیل failover lifecycle دانست.

### 30.4 تست‌های catalog و Trigger

- `test/production-migration.test.ts` زنجیرهٔ baseline را روی D1 محلی جداگانه اعمال‌شده بررسی می‌کند، وجود مجموعهٔ پایهٔ جدول‌ها را می‌سنجد، حداقل شمار جدول/index/trigger را کنترل می‌کند و حضور Triggerهای مهم از جمله Worker terminal health، Assignment capacity release، failover activation، Subscription status guard، suspend safe-shutdown و reactivation readiness را assert می‌کند.
- `test/d1-schema.test.ts` نیز وجود Triggerهای failover/capacity و جدول‌های اصلی را در fixture زیرساخت کنترل می‌کند.

این تست‌ها نصب و حضور objectهای کلیدی را تقویت می‌کنند، اما به‌تنهایی برابری دقیق تمام objectهای `sqlite_master` با یک manifest نسخه‌دار، نبود Trigger legacy ناخواسته، یا هماهنگی رفتار Triggerهای lifecycle با Gate را assert نمی‌کنند. هیچ‌یک از تست‌های بررسی‌شده، Gate runtime یا سناریوی unknown outcome بین چند DO را اجرا نمی‌کند.

### 30.5 ماتریس پوشش تست در برابر پروتکل مصوب

| حوزه | پوشش مشاهده‌شده | پوشش اثبات‌نشده |
|---|---|---|
| Failover | سلامت مقصد، ظرفیت نامعلوم، انتقال measured/commitment، replay تصمیم | Gate close، per-Subscription ticket drain، revision/fencing و cross-DO recovery |
| Suspension | permission، D1 batch، audit، idempotency و conflict | Gate barrier، Ticketهای در حال اجرا، readback و unknown outcome |
| Quota projection | حفظ reserved/remaining/held پس از revoke شدن projection | settlement واقعی Grant و release مبتنی بر terminal evidence |
| Failover Outbox | retry، lock reclaim، backoff و dead-letter اعلان | تکمیل lifecycle failover یا آزادسازی منابع اتصال |
| Migration catalog | اعمال schema محلی و وجود Triggerهای منتخب/حداقل شمار objectها | manifest دقیق نهایی و تست سازگاری Trigger با Gate |
| Admission Gate | تصمیمات و قراردادهای معماری G1–G7 مستند شده‌اند | پیاده‌سازی و تست اجرایی Gate وجود ندارد |

### 30.6 نتیجهٔ این پاس

تست‌های موجود برای منطق فعلی failover، تعلیق و اعلان Outbox مفید و در بخش‌های خود واقعی‌اند؛ اما هیچ‌کدام اثبات‌کنندهٔ Admission Gate protocol نیستند. نکتهٔ مثبت مهم این است که تست تعلیق، باقی ماندن رزرو سهمیه پس از revoke شدن Lease projection را به‌طور صریح assert می‌کند؛ این باید به‌عنوان invariant در تست‌های آینده حفظ شود.

Stage 0 همچنان **partial / incomplete** است. پیش از اعلام readiness باید تست‌های Gate barrier و Ticket drain، revision CAS/fencing، RPC authentication/replay، و recovery نتیجهٔ نامعلوم برای هر مرز D1/DO طراحی شوند. همچنین schema catalog دقیق نهایی باید از DB محلی ساخته‌شده با تمام Migrationها استخراج و با فهرست مورد انتظار مقایسه شود.

این پاس فقط مستندسازی ممیزی است؛ هیچ runtime، DDL، migration، binding، route، secret، scheduler، Cloudflare resource، deployment یا production activation تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 31. تفکیک تست‌های Admission/Coordinator/Quota موجود از Admission Gate جدید (2026-12-26)

### 31.1 Admission Saga فعلی

`test/connection-admission-saga.test.ts` سناریوهای زیر را روی Memory Coordinator و Memory Quota Ledger پوشش می‌دهد:

- ترتیب reserve → quota admission → Coordinator activation و replay idempotent.
- رد شدن quota بدون ساخت Session/Grant و abort کردن reservation در حالت pending.
- حفظ pending slot وقتی نتیجهٔ quota admission یا وضعیت Ledger نامعلوم است.
- عدم compensation پس از پاسخ مبهم activation.
- تبدیل quota به `uncertain` پیش از abort قطعی، و حفظ reservation در این فاصله.
- retry compensation نامعلوم و سپس abort امن pending slot.
- توقف fail-closed در صورت conflict هویت quota برای request identity تکراری.

این تست‌ها برای منطق saga فعلی و مدیریت unknown outcome مفیدند، اما چون وابستگی‌ها Memory fake هستند، persistence واقعی DO یا Gate serialization را ثابت نمی‌کنند.

### 31.2 Relay admission barrier فعلی

`test/relay-admission-orchestrator.test.ts` نشان می‌دهد Relay فقط پس از readback معتبر Coordinator و Session/Grant شروع می‌شود؛ از `grantedBytes` استفاده می‌کند، نه `requestedBytes`. همچنین stale fencing token، Grant غیر-open، Grant منقضی‌شده در لحظهٔ readback و رد شدن bridge start را fail-closed/uncertain می‌کند. در رد bridge، Coordinator فعال همچنان occupied باقی می‌ماند.

این تست نیز Memory fake دارد. این barrier، readback پیش از Relay را اثبات می‌کند، اما Gate ticket/revision را ندارد و معادل مرحله‌های 5 تا 8 ترتیب G3 نیست.

### 31.3 Connection Coordinator Durable Object

`test/connection-coordinator-do.test.ts` با SQLite-backed DO موارد مهم‌تری را مستقیماً بررسی می‌کند:

- serialization فرمان‌های هم‌زمان و deduplication retry هم‌زمان؛
- باقی ماندن connection record و command receipt پس از eviction/reactivation؛
- باقی ماندن connection در ظرفیت occupied پس از revoke تا زمان close confirmation صریح؛
- رد confirmClose مستقیم وقتی connection هنوز `closing` نشده؛
- release فقط برای pending slot با evidence مستقل `relayHandoff: not_started` و ثبت وضعیت جداگانهٔ `aborted`.

این تست‌ها invariantهای Coordinator را تقویت می‌کنند و با G6 سازگارند: Gate close یا revoke به‌تنهایی Coordinator slot را آزاد نمی‌کند. اما Gate barrier و auth/fencing بین سرویس‌ها را آزمایش نمی‌کنند.

### 31.4 Quota Ledger Durable Object

`test/worker-native-quota-ledger-do.test.ts` پوشش عملیاتی قابل‌توجهی دارد:

- Grant نامطمئن رزرو را نگه می‌دارد و گزارش دیررس می‌تواند آن را settle کند؛
- گزارش دیررس پس از expiry/revocation قابل‌settlement است، بدون باز شدن دوبارهٔ allocation؛
- close/revoke با Grantهای باز، برای هر Grant رویداد `grant.uncertain` می‌سازد و رزرو را حفظ می‌کند؛
- Outbox eventها ترتیب و identity پایدار دارند، delivery acknowledgment idempotent است و خرابی درج Outbox، تغییر quota state را rollback می‌کند؛
- state و Outbox پس از DO eviction بازیابی می‌شوند؛
- state malformed یا correlation identity نامعتبر fail-closed می‌شود؛
- revoke شدن Subscription، Grant باز را `uncertain` می‌کند و reservation را آزاد نمی‌کند؛
- partial Grant دقیق، replay و conflict identity تست شده است؛
- Grantهای unsettled بعد از revocation محفوظ می‌مانند تا evidence معتبر برسد.

این شواهد، authority و recovery داخلی Quota Ledger را بهتر از تست‌های صرفاً Memory پوشش می‌دهند. با این حال، هماهنگی چند DO با Admission Gate و ترتیب Gate barrier پیش از mutationهای D1 را ثابت نمی‌کنند.

### 31.5 Scheduler و callerهای فعلی در entrypoint

در `src/index.ts`، scheduled entrypoint فعلی فقط این dispatcherها را اجرا می‌کند: Quota Outbox، اعلان Failover و Worker infrastructure reconciliation. مسیر Worker reconciliation به‌روزرسانی infrastructure/deployment metadata است؛ در این entrypoint، Worker health monitor/status writer یا Subscription activation/expiry/cancellation dispatcher دیده نمی‌شود. این مشاهده با sweep قبلی 93 فایل Source سازگار است، اما همچنان محدود به repository و entrypoint فعلی است.

### 31.6 مرز دقیق میان قابلیت‌های موجود و Gate جدید

| قابلیت | وضعیت قابل‌اثبات |
|---|---|
| Connection Admission Saga و unknown outcome | وجود دارد؛ تست Memory fake دارد |
| Relay start پس از authoritative readback | وجود دارد؛ تست orchestration با Memory fake دارد |
| Coordinator persistence، command replay و slot lifecycle | وجود دارد؛ SQLite-backed DO تست شده |
| Quota Ledger reservation، uncertain settlement و Outbox recovery | وجود دارد؛ DO SQLite تست شده |
| Gate اختصاصی per-Subscription و monotonic admission revision | در Source/Binding/Test tree فعلی پیدا نشد؛ در سطح معماری G1/G2 مصوب است |
| Gate ticket issuance/completion و lifecycle close/drain | implementation/test اجرایی پیدا نشد |
| G7 service identity authentication و authorization برای RPCهای داخلی Gate/Coordinator/Ledger | تست اجرایی در این مجموعه شناسایی نشد |
| fan-out سلامت Worker به Gateهای همهٔ Subscriptionهای متأثر | caller فعلی شناسایی نشد |

### 31.7 نتیجه

VIRAN از قبل اجزای واقعی مهمی برای Saga، Coordinator و Quota Ledger دارد؛ بنابراین Stage D3 نباید آن‌ها را دوباره‌سازی یا authority آن‌ها را در Gate ادغام کند. Admission Gate یک لایهٔ serialization و lifecycle barrier جدید است که باید روی این اجزا بنشیند و به‌صورت جداگانه تست شود. به‌ویژه، تست‌های موجودِ Coordinator و Ledger شواهد مهمی برای حفظ ظرفیت occupied و رزروهای uncertain فراهم می‌کنند و باید در تست‌های integration آینده به‌عنوان invariantهای زیرین حفظ شوند.

Stage 0 همچنان **partial / incomplete** است. مرحلهٔ بعدی تکمیل writer matrix واحد و سپس طرح تست integration برای ترتیب G3/G4/G5/G6/G7 است؛ این مرحله هنوز مجوز implementation یا تغییر قراردادهای مصوب نیست.

این پاس فقط مستندسازی ممیزی است؛ هیچ runtime، DDL، migration، binding، route، secret، scheduler، Cloudflare resource، deployment یا production activation تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 32. ماتریس یکپارچهٔ نویسندگان چرخهٔ عمر و Gate barrier (2026-12-26)

این ماتریس، یافته‌های Source، Migration و تست را در یک محل جمع می‌کند. «نامشخص» یعنی در محدودهٔ بررسی‌شده شاهد کافی پیدا نشده است؛ نه اینکه قطعاً هیچ caller یا مسیر خارجی وجود ندارد.

| موجودیت/ستون‌های اثرپذیر | نویسنده و نوع | caller/ورودی قابل‌ردیابی | پیش‌شرط/CAS فعلی | Gate و revision موردنیاز | readback، idempotency و بازیابی موجود |
|---|---|---|---|---|---|
| `workers.status` | نویسندهٔ مستقیم در Source پیدا نشد؛ Trigger پس از تغییر health، Assignmentها را fail می‌کند | health writer/caller نامشخص؛ failover فقط health را می‌خواند | Trigger بر status نهایی Worker اجرا می‌شود؛ مسیر تولیدکنندهٔ آن نامشخص | G5: intent پایدار Worker، fan-out برای هر Subscription، close Gate و drain ticket پیش از Assignment terminal | تست Trigger وجود دارد؛ caller سلامت و recovery orchestration اثبات نشده |
| `worker_assignments.status` | `worker-failover.ts`؛ D1 batch، source active/draining→failed و target provisioning→active؛ همچنین Worker health Trigger | `requestWorkerFailover` شناخته شده؛ health writer نامشخص | شرط status/ID در batch وجود دارد، اما CAS دقیق Subscription revision و source generation پیش از target activation دیده نشد | G5 برای هر Subscription متأثر؛ Gate close/ticket resolution قبل از هر terminal/activation write؛ revision binding و fencing | failover replay و capacity تست شده؛ Gate barrier و cross-DO unknown recovery نشده |
| `subscriptions.status` تعلیق | `subscription-operator-transitions.ts`؛ D1 batch active→suspended | operator transition service؛ مسیر ورودی کامل در این ممیزی exhaust نشده | permission/current-status و idempotency key؛ D1 batch اتمیک | G4: close Gate، resolve/drain ticketها، توقف روی outcome نامعلوم، سپس guarded D1 mutation و readback | تست permission، audit، replay/conflict دارد؛ Gate/readback چند DO ندارد |
| `subscriptions.status` exhaustion | Trigger نهایی `trg_usage_batch_validation_apply` در مسیر Data Plane usage | usage batch validation؛ ورودی از Data Plane | validation/receipt و Triggerهای quota؛ Gate check در همان مسیر دیده نشد | تغییر authorization باید با G2 revision و G4 barrier هماهنگ شود؛ روش handoff میان accounting transaction و Gate هنوز طراحی نشده | تست quota/usage وجود دارد؛ ترتیب Gate-first و unknown recovery اثبات نشده |
| `subscriptions.used_bytes/reserved_bytes` و `quota_leases` | Quota Ledger outbox projection و Triggerهای migration؛ projection/accounting | Quota Ledger Outbox dispatcher و Data Plane usage path | inbox identity/hash، outbox claim و evidence guards | به‌خودی‌خود writer admission authorization نیست؛ exhaustion ناشی از quota باید مسیر جداگانهٔ Gate داشته باشد | Outbox replay و settlement evidence تست شده؛ D1 projection هرگز به‌تنهایی Grant settlement یا Coordinator close نیست |
| `subscription_credentials` active/revoked | `active-credential-issuance.ts` و operator suspension؛ D1 batch/guards | Credential issuance service؛ callerهای نهایی باید در caller sweep بسته شوند | binding به Assignment/Worker و idempotent issuance metadata/guard | Credential rotation/revocation تحت G2 revision و G4 Gate barrier؛ اتصال‌های موجود مطابق G6 جدا مدیریت شوند | تست issuance/guard وجود دارد؛ Gate revision/barrier در این مسیر اثبات نشده |
| Subscription pending provisioning | `commerce-provisioning-intake.ts`؛ INSERT با `pending_provision` و job | commerce intake از Outbox | deterministic identity/job idempotency | Gate projection/revision باید پیش از باز شدن admission در activation آینده آماده شود؛ pending به‌تنهایی مجوز admission نیست | تست intake/job وجود دارد؛ final activation caller در 93 فایل Source شناسایی نشد |
| Subscription activation | writer نهایی pending_provision→active در Source شناسایی نشد | downstream/manual/external caller نامشخص؛ job runner فقط tuple فعال را می‌خواند | پیش‌شرط نهایی و CAS نامشخص | G1/G2 bootstrap و revision، سپس admission فقط پس از تکمیل G3/Gate | activation runtime و تست caller آن اثبات نشده |
| Subscription cancellation | writer/operator function در Source شناسایی نشد | caller نامشخص | semantics و CAS نامشخص | در صورت اضافه‌شدن، G4 barrier و رفتار اتصال‌های موجود باید طبق علت cancellation مشخص شود | implementation و تست اجرایی پیدا نشد |
| Subscription expiry | writer/scheduler در Source/entrypoint شناسایی نشد | scheduled handler فعلی فقط quota outbox، failover notification و infra reconciliation را dispatch می‌کند | deadline/clock/caller نامشخص | در صورت اضافه‌شدن، G4 barrier و policy علت‌محور لازم است | implementation و expiry scheduler اثبات نشده |
| Reactivation | Migration 0004 guard دارد؛ production caller در Source شناسایی نشد | caller نامشخص | DB readiness guard موجود؛ orchestration caller نامشخص | Gate/revision باید قبل از admission مجدد برقرار شود | guard تست/مهاجرت دارد؛ caller اجرایی Gate-aware اثبات نشده |
| Assignment capacity reservations | SQL Triggerهای terminal Assignment و failover | Triggerها پس از Assignment transition | ظرفیت measured/commitment و evidence/guardهای مربوط | ظرفیت Worker با slot اتصال یا Grant یکی نیست؛ Gate barrier باید قبل از Assignment terminal transition انجام شود | ظرفیت و failover تست شده؛ release ظرفیت، release Coordinator/Quota نیست |
| Coordinator connection slots | ConnectionCoordinatorDO؛ فرمان‌های reserve/activate/revoke/close/abort | Saga و Relay orchestration | command ID، payload hash، fencing token و close/abort evidence | Gate باید پیش از reserve و پیش از شروع Relay در G3 ticket معتبر بدهد؛ G6 terminal lifecycle جداست | SQLite DO serialization/replay/eviction/close evidence تست شده؛ Gate integration ندارد |
| Quota Session/Grant | QuotaLedgerDO؛ session/grant/settlement/uncertain | Saga، Relay و Outbox | شناسه‌ها، Grant lease، report identity و evidence | Gate باید پیش از Session/Grant مجوز revision-bound بدهد؛ Gate close به‌تنهایی settlement نیست | SQLite DO persistence، uncertain، late report، partial Grant و Outbox recovery تست شده |

### 32.1 قواعد خواندن ماتریس

1. **D1 status guard با Gate barrier برابر نیست.** Trigger می‌تواند transition نامعتبر را رد کند، اما نمی‌تواند Gate DO را ببندد یا ticketهای قبلی را drain کند.
2. **Assignment capacity release با connection slot release برابر نیست.** این‌ها دو منبع ظرفیت مستقل‌اند.
3. **Quota lease projection با Grant authority برابر نیست.** حتی `revoked` شدن projection، evidence settlement یا مجوز release نیست.
4. **وجود service module یا تست fixture با caller تولیدی برابر نیست.** activation، health ingestion، cancellation، expiry و reactivation تا یافتن caller واقعی unresolved می‌مانند.
5. هر writer باید در implementation آینده، command identity ثابت، payload hash، current-state predicate، revision/fencing، authoritative readback و recovery نتیجهٔ نامعلوم را به‌صورت مستقل مشخص کند؛ هیچ یک از این موارد نباید با حدس یا timeout تکمیل شود.

## 33. بررسی دقیق‌تر پوشش Migration catalog و وضعیت Stage 0 (2026-12-26)

### 33.1 آنچه تست فعلی واقعاً اجرا می‌کند

- `test/apply-migrations.ts` با `applyD1Migrations`، آرایهٔ Migrationهای `migrations/` را روی D1های محلی مجزا از جمله `PRODUCTION_MIGRATION_DB` اعمال می‌کند.
- `test/production-migration.test.ts` وجود جدول‌های منتخب، ستون‌ها، Triggerهای منتخب و حداقل تعداد objectها را assert می‌کند: حداقل 41 table، حداقل 53 index و حداقل 68 trigger.
- تست‌ها Triggerهای مهم health/failover/capacity و Subscription guards را با نام مشخص بررسی می‌کنند.

### 33.2 چیزی که هنوز اثبات نمی‌شود

تست فعلی خروجی کامل `sqlite_master` را به manifest نسخه‌دار و exact مقایسه نمی‌کند؛ بنابراین:
- exact مجموعهٔ تمام table/index/trigger/viewها و SQL تعریف آن‌ها به‌عنوان snapshot مورد انتظار assert نشده؛
- نبود object legacy یا Trigger ناخواسته فقط با minimum count ثابت نمی‌شود؛
- تطابق دقیق catalog بعد از اجرای زنجیرهٔ کامل با فهرست مستقل مورد انتظار هنوز اثبات نشده است.

در نتیجه، می‌توان گفت زنجیرهٔ 54 Migration در تست محلی اجرا می‌شود و objectهای منتخب/حداقل شمار آن‌ها بررسی می‌شوند؛ اما نباید ادعا کرد full exact `sqlite_master` catalog verification قبلاً انجام شده است. این کار یک gap تست/ممیزی باقی‌مانده است، نه مجوز تغییر Schema یا اجرای Migration روی Cloudflare.

### 33.3 چک‌لیست نهایی Stage 0

| مورد | وضعیت |
|---|---|
| Sweep تمام 54 Migration و ترتیب replacement Triggerها | تکمیل‌شده برای commit audit |
| Sweep الگوهای مستقیم lifecycle در 93 فایل Source | تکمیل‌شده به‌صورت pattern sweep؛ dynamic/external callerها محدودیت دارند |
| بررسی هدفمند تست‌های failover/suspend/Outbox | تکمیل‌شده |
| بررسی Saga/Relay/Coordinator/Quota DO test boundaries | تکمیل‌شده |
| ماتریس یکپارچهٔ writer، caller، CAS و Gate | این بخش مستند شد؛ callerهای unresolved همچنان بازند |
| exact SQLite catalog manifest | باز |
| caller نهایی Worker health writer | باز |
| caller نهایی Subscription activation | باز |
| cancellation/expiry/reactivation production paths | باز |
| integration test برای Gate ticket/revision/barrier و G7 RPC | باز؛ Gate هنوز implementation ندارد |
| recovery end-to-end میان Gate/D1/Coordinator/Quota Ledger | باز |

**نتیجه:** Stage 0 همچنان **partial / incomplete** است. بخش inventory مستندات اکنون ماتریس واحد دارد، اما closure وابسته به حل callerهای نامشخص، exact catalog manifest و طراحی تست‌های integration Gate است. هیچ تصمیم محصولی جدیدی در این بخش فرض نشده و هیچ G1–G7 تغییر نکرده است.

این تغییر فقط مستندسازی ممیزی است؛ runtime، test implementation، DDL، migration، binding، route، secret، scheduler، Cloudflare resource، deployment یا production activation تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.

## 34. ممیزی دقیق پوشش Catalog در آزمون Migration

### شواهد مستقیم از پیکربندی و آزمون‌ها

- `vitest.config.ts`، فهرست Migrationهای مسیر `migrations/` را با `readD1Migrations` می‌خواند و آن را در binding محلی `PRODUCTION_MIGRATIONS` قرار می‌دهد.
- `test/apply-migrations.ts` همین فهرست را با `applyD1Migrations` روی `PRODUCTION_MIGRATION_DB` و چند D1 محلی مجزا اعمال می‌کند. بنابراین آزمون، زنجیرهٔ Migration نسخهٔ مخزن را در محیط تست محلی اجرا می‌کند؛ این کار به دیتابیس Production متصل نیست.
- `test/production-migration.test.ts` نام چند جدول مهم را بررسی می‌کند و برای جدول‌ها، indexها و triggerها فقط حداقل تعداد می‌خواهد: به‌ترتیب 41، 53 و 68. شرط تعداد از نوع `>=` است، نه تطبیق دقیق.
- همان فایل چند ستون، چند Trigger و بخشی از SQL تعریف جدول/Trigger را با `PRAGMA table_info` و queryهای انتخابی `sqlite_master` بررسی می‌کند.
- `test/d1-schema.test.ts` نیز مجموعه‌ای انتخابی از جدول‌ها و Triggerها را برای دیتابیس fixture بررسی می‌کند؛ این آزمون، فهرست کامل Production catalog نیست.

### نتیجهٔ محدود و قطعی

آزمون فعلی ثابت می‌کند Migrationهای پیکربندی‌شده روی D1های محلی تست اعمال می‌شوند و مجموعه‌ای از اشیای منتخب و حداقل تعداد اشیا وجود دارد. اما موارد زیر را ثابت نمی‌کند:

1. برابری دقیق نام و نوع تمام اشیای نهایی با یک manifest نسخه‌بندی‌شده؛
2. برابری متن نهایی DDL/SQL برای تمام جدول‌ها، indexها، Triggerها و Viewها؛
3. نبود Trigger یا View ناخواسته‌ای که از بررسی‌های انتخابی و شمارش حداقلی عبور کند؛
4. تطبیق دقیق catalog دیتابیس زندهٔ Cloudflare با catalog مورد انتظار.

پس «اجرای کامل زنجیرهٔ Migration در D1 محلی» انجام می‌شود، اما «تأیید دقیق تمام اشیای Catalog» هنوز انجام نشده است. این دو ادعا نباید یکی تلقی شوند.

### قرارداد پیشنهادی برای بستن شکاف در Stage 0 — فقط طراحی

پیش از هر پیاده‌سازی، manifest باید برای یک نسخهٔ مشخص از زنجیرهٔ Migration و محیط SQLite/D1 مشخص شود و حداقل این موارد را تعیین کند:

- مجموعهٔ مورد انتظار اشیا با فیلدهای `type`, `name`, `tbl_name` و SQL نهایی؛
- دامنهٔ اشیا: table، index، trigger و view؛
- رفتار صریح با اشیای داخلی SQLite، autoindexها و جدول ردیابی `d1_migrations`؛ این موارد نباید با فیلتر ضمنی و بدون مستندسازی حذف شوند؛
- روش canonicalization متن SQL، بدون حذف تفاوت معنایی یا تغییر ترتیب/قیدهایی که بخشی از قرارداد هستند؛
- fingerprint یا hash نسخهٔ manifest و اتصال آن به نسخه/commit زنجیرهٔ Migration؛
- assertion شکست‌محور برای هر شیء مفقود، اضافه یا تغییرکرده، به‌جای شمارش حداقلی؛
- آزمون جداگانهٔ ساختار ستون‌ها، foreign keyها و indexهای مؤثر، در صورتی که صرف متن `sqlite_master` برای اثبات آن‌ها کافی نباشد.

Manifest باید از خروجی واقعی همان زنجیرهٔ Migration در محیط محلی تست تولید و بازبینی شود؛ نباید نام یا SQL مورد انتظار را حدس زد یا صرفاً از روی فایل‌های Migration به‌عنوان catalog نهایی فرض کرد. تا زمان تولید و مقایسهٔ چنین manifestای، این آیتم باز می‌ماند.

**مرز ایمنی:** این بخش فقط ثبت شواهد و قرارداد طراحی است. هیچ Migration، DDL، تست اجرایی، binding، منبع Cloudflare یا دیتابیس Production تغییر نکرده است.


## 35. بازبینی تکمیلی مسیرهای Provisioning و مرزهای فراخوانی (2026-12-26)

### 35.1 نتیجهٔ CI سند آزمون یکپارچه

برای Commit `a58a2bb26ce16109f4d387e3c2a55731410ff57d`، هر سه Check الزامی موفق شدند:
- SQLite schema and accounting tests: success
- Worker typecheck and runtime tests: success
- All required CI checks: success

این نتیجه فقط اعتبارسنجی مخزن و تست‌های فعلی است؛ چون سند جدید صرفاً طراحی آزمون است، موفقیت CI به معنی اجرای آزمون‌های Gate نیست. هیچ Gate runtime در این Commit اضافه نشده است.

### 35.2 مرز واقعی Worker entrypoint

بازخوانی مستقیم `src/index.ts` در شاخهٔ ممیزی نشان می‌دهد:
- Exportهای Durable Object همچنان `QuotaLedgerDO`، `ProvisionerReplayDO` و `ConnectionCoordinatorDO` هستند؛ Admission Gate export یا binding در این فایل دیده نمی‌شود.
- Fetch routeهای مشاهده‌شده شامل Telegram webhook، مسیر gated مربوط به Data Plane key challenge و health هستند؛ route مربوط به Admission Gate یا VLESS Relay در این entrypoint دیده نمی‌شود.
- Scheduled handler فقط Quota Outbox، اعلان Failover و Worker infrastructure reconciliation را dispatch می‌کند.
- هیچ dispatch مربوط به Commerce Provisioning Job Runner، Subscription activation، expiry، cancellation یا Worker health monitor/status writer در این handler مشاهده نشد.

این یافته دربارهٔ entrypoint فعلی است؛ invocation خارجی، دستی یا deployment خارج از مسیر بررسی‌شده را رد نمی‌کند.

### 35.3 Job Runner چه کاری انجام می‌دهد و چه کاری انجام نمی‌دهد

بازخوانی مستقیم `src/services/commerce-provisioning-job-runner.ts`:
- `claimNextCommerceProvisioningJob` فقط job را با lease و lock token claim می‌کند و tuple Subscription/Order/Order Item را می‌خواند.
- `completeCommerceProvisioningJob` فقط زمانی job را completed می‌کند که Subscription از قبل active، Assignment از قبل active و Credential متناظر از قبل active باشد و زمان/lease نیز معتبر باشد.
- `retryCommerceProvisioningJob` فقط lease جاری را برای retry یا dead-letter آزاد می‌کند.
- در خود این ماژول، عملیات تخصیص Worker، فعال‌سازی Subscription/Assignment یا صدور Credential فراخوانی نمی‌شود؛ completion یک بررسی پسینی است، نه provisioning/activation writer.

بازخوانی مستقیم `commerce-provisioning-intake.ts` نیز با قرارداد مستند قبلی سازگار است: intake، Subscription در حالت `pending_provision` و job پایدار ایجاد می‌کند؛ تخصیص Worker، Credential issuance، Telegram delivery یا Cloudflare API call در این تابع انجام نمی‌شود.

### 35.4 وضعیت callerهای نهایی

در محدودهٔ Source و entrypoint بازبینی‌شده، caller تولیدی/dispatch قابل‌اثباتی برای اجرای Commerce Provisioning Job Runner و سپس فعال‌سازی نهایی Subscription پیدا نشد. بنابراین این موارد همچنان **unresolved** هستند:
- چه کسی job را claim و اجرا می‌کند؛
- چه callerای Worker allocation و Assignment activation را انجام می‌دهد؛
- چه callerای Credential issuance را به provisioning job متصل می‌کند؛
- چه مسیر guarded نهایی Subscription را از `pending_provision` به `active` می‌برد؛
- health status نویسندهٔ نهایی Worker کجاست؛
- cancellation، expiry و reactivation از کدام ورودی تولیدی فراخوانی می‌شوند.

نبودن نتیجه در جست‌وجوی نمادهای محدود یا نبود dispatch در `src/index.ts` به‌تنهایی اثبات نمی‌کند که هیچ invocation خارجی/پویا وجود ندارد. این گزارش صرفاً می‌گوید caller در مسیرهای بازبینی‌شده هنوز source-proven نشده است.

### 35.5 اثر بر آمادگی Stage 0

| مورد | نتیجهٔ بازبینی |
|---|---|
| CI سند integration-test design | موفق؛ 3/3 required checks |
| Admission Gate runtime/export/binding | هنوز وجود ندارد/در این شاخه پیاده‌سازی نشده |
| Commerce intake | ایجاد pending Subscription و job؛ نه activation |
| Commerce job runner | claim/retry/complete بر اساس tuple فعال از قبل موجود؛ نه provisioner |
| Job runner scheduled dispatch در entrypoint | مشاهده نشد |
| نهایی‌سازی Subscription activation | unresolved |
| Worker health writer/caller | unresolved |
| cancellation/expiry/reactivation caller | unresolved |

**نتیجه:** Stage 0 همچنان partial/incomplete است. پیش از هر implementation باید caller واقعی و orchestration مالک هر lifecycle transition مشخص شود؛ ساخت scheduler یا فرض کردن job runner به‌عنوان provisioner، بدون تصمیم و شواهد بیشتر، مجاز یا مستند نیست.

**مرز ایمنی:** این پاس فقط بازخوانی Source و مستندسازی است. هیچ runtime، تست اجرایی، SQL/DDL، Migration، binding، route، secret، scheduler، Cloudflare resource یا Production تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 36. ممیزی مرز ورودی Telegram و Callerهای عملیاتی (2026-12-26)

### 36.1 زنجیرهٔ ورودی قابل‌مشاهده

- در `src/index.ts` مسیر `/telegram/webhook` به `handleTelegramWebhook` واگذار می‌شود.
- `src/telegram/webhook.ts` پس از اعتبارسنجی webhook، پیام‌های غیر-bootstrap را به `handleTelegramWalletCommand` می‌فرستد.
- فهرست فرمان‌های پشتیبانی‌شده در `src/telegram/wallet-commands.ts` محدود به `/start`، `/help`، `/wallet`، `/deposit`، `/mydeposits`، `/deposits`، `/approve`، `/reject`، `/receipt` و `/buy` است.
- در این handler، فرمان عملیاتی برای suspend/cancel/reactivate/expire کردن Subscription یا تغییر health/status مربوط به Worker مشاهده نشد. عملیات مالی و خرید نیز به‌تنهایی Caller چرخهٔ عمر Provisioning یا Subscription محسوب نمی‌شوند.

### 36.2 نتیجه و محدودیت

این بازبینی نشان می‌دهد Telegram webhook فعلی، در مسیر Source بررسی‌شده، ورودی مستقیم برای transitionهای lifecycle مورد بحث ارائه نمی‌کند. این یافته نبود API خصوصی، invocation دستی، job runner خارجی، فراخوانی پویا یا Caller خارج از مخزن/Entry Point را اثبات نمی‌کند. بنابراین مالک نهایی این transitionها همچنان unresolved باقی می‌ماند و نباید با حدس، یک فرمان Telegram یا Scheduler جدید به‌عنوان Caller معرفی شود.

### 36.3 اثر بر Stage 0

| مسیر | نتیجه |
|---|---|
| Telegram webhook → wallet command handler | زنجیرهٔ فراخوانی مستقیم شناسایی شد |
| فرمان‌های Telegram برای Subscription lifecycle | در فهرست فرمان‌های بررسی‌شده مشاهده نشد |
| Caller نهایی suspend/cancel/expiry/reactivation | unresolved |
| Caller نهایی Worker health writer | unresolved |
| Commerce provisioning job runner invocation | unresolved؛ در Scheduled handler فعلی dispatch مشاهده نشد |

**مرز ایمنی:** این بخش فقط ممیزی Source و مستندسازی است؛ هیچ runtime، فرمان Telegram، API، scheduler، تست اجرایی، DDL، Migration، binding، secret، Cloudflare resource یا Production تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 37. ممیزی Workflowهای GitHub و محرک‌های پیکربندی‌شده (2026-12-26)

### 37.1 فهرست Workflowهای موجود در شاخهٔ ممیزی

فهرست مستقیم `.github/workflows/` در این شاخه دو فایل نشان می‌دهد:

1. `.github/workflows/required-ci.yml`
   - محرک‌ها: `pull_request` با path filter، `push` فقط روی شاخه‌های `main` و `develop` با path filter، و `workflow_dispatch`.
   - Jobها فقط آزمون‌های SQLite/schema/accounting، typecheck و Worker runtime tests را اجرا می‌کنند.
   - مرحلهٔ deploy عمداً خروجی «VIRAN deployment is blocked.» را انتظار دارد و در صورت اجرا نشدن guard، CI را fail می‌کند.
   - هیچ `schedule`، `repository_dispatch`، `workflow_run` یا `workflow_call` در تعریف این Workflow دیده نشد.
   - `workflow_dispatch` در این فایل فقط CI را اجرا می‌کند؛ caller چرخهٔ عمر Subscription یا Worker health نیست.

2. `.github/workflows/import-private-snapshot.yml`
   - تنها با `workflow_dispatch` و ورودی commit دقیق `source_sha` اجرا می‌شود.
   - snapshot مشخص‌شده از مخزن خصوصی `mfeyziaz-web/viran` را checkout، اسکن secret و سپس به مخزن عمومی مقصد import می‌کند.
   - این Workflow مجوز `contents: write` و `actions: write` دارد، در صورت تغییر فایل‌ها روی `main` push می‌کند و سپس `required-ci.yml` را برای `main` dispatch می‌کند.
   - این مسیر یک فرایند دستی import/publish مخزن است؛ هیچ Subscription، Assignment، Credential یا Worker health lifecycle را اجرا یا تغییر نمی‌دهد.
   - در تعریف بررسی‌شده، cron یا invocation خودکار برای این import وجود ندارد.

### 37.2 Wrangler و Package scripts

- در `wrangler.jsonc` پیکربندی بررسی‌شده، فقط env تست، D1های محلی تست و Bindingهای سه Durable Object موجود تعریف شده‌اند. بخش `triggers.crons`، Queue producer/consumer یا binding اختصاصی Commerce Provisioning در این فایل مشاهده نشد.
- `package.json` اسکریپت‌های `dev`، `typecheck`، `test`، `test:watch`، `cf-typegen`، `deploy` (guard مسدودکننده) و `deploy:dry-run` را تعریف می‌کند. اسکریپت اجرایی مستقلی برای claim/dispatch کردن Commerce Provisioning jobs، Subscription expiry/cancellation یا Worker health ingestion وجود ندارد.
- این یافته‌ها فقط فایل‌های پیکربندی و شاخهٔ ممیزی را توصیف می‌کنند؛ نبود Worker، workflow، binding یا caller خارج از این مخزن/شاخه را ثابت نمی‌کنند.

### 37.3 جمع‌بندی Callerهای خارجی و مرز ادعا

| سطح بررسی | نتیجهٔ مستقیم | اثر بر lifecycle |
|---|---|---|
| `.github/workflows/` | دو Workflow: required CI و import دستی snapshot | هیچ Workflow چرخهٔ عمر Subscription یا Worker health را dispatch نمی‌کند |
| CI `workflow_dispatch` | اجرای تست و typecheck؛ deploy guard باید مسدود بماند | فقط validation مخزن؛ نه provisioning |
| Snapshot import | import دستی commit دقیق و push به `main`، سپس dispatch CI | عملیات انتشار Source؛ نه runtime lifecycle |
| Wrangler config | bindingهای محلی تست؛ cron/Queue trigger در فایل مشاهده نشد | caller زمان‌بندی‌شدهٔ دیگری از این فایل قابل اثبات نیست |
| Package scripts | اسکریپت تست/توسعه و deploy guard | job runner عملیاتی از package scripts قابل اثبات نیست |

**نتیجهٔ محدود:** پس از بررسی مستقیم Workflowها، entrypoint، Wrangler config، package scripts، Telegram handler و خود Commerce Provisioning Job Runner، هنوز هیچ caller داخل مخزن که jobهای Provisioning را به اجرا برساند و transition نهایی Subscription/Assignment/Credential را انجام دهد، source-proven نشده است. همین‌طور caller نهایی تغییر Worker health، expiry، cancellation و reactivation unresolved است. جست‌وجوی نمادهای GitHub در این پاس نتیجهٔ قابل اتکایی نداد؛ بنابراین نتیجهٔ منفی آن جست‌وجو به‌عنوان اثبات نبود caller استفاده نمی‌شود.

### 37.4 گام بعدی ممیزی

پیش از بستن Stage 0، باید هر مسیر خارج از این مخزن که واقعاً مسئول اجرای Provisioning یا ثبت Worker health است با مدرک قابل بازبینی معرفی شود (برای نمونه مخزن/سرویس جداگانه، تنظیمات deployment یا invocation دستی مستند). تا آن زمان:
- هیچ cron، Queue consumer، API route یا Telegram command جدیدی به‌عنوان راه‌حل فرض نمی‌شود؛
- هیچ lifecycle writer جدیدی ایجاد نمی‌شود؛
- Stage 0 همچنان partial/incomplete باقی می‌ماند.

**مرز ایمنی:** این پاس فقط Source/configuration audit و مستندسازی است. هیچ runtime، Workflow، secret، binding، route، scheduler، Queue، DDL، Migration، Cloudflare resource، deployment یا Production تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 38. بررسی فقط‌خواندنی منابع Cloudflare برای یافتن Runtime مربوط به VIRAN (2026-12-26)

### 38.1 محدوده و روش

با دسترسی فقط‌خواندنی، فهرست Accountهای در دسترس، فهرست Worker Scriptها و فهرست D1 Databaseها بررسی شد. هیچ منبعی ایجاد، ویرایش، حذف، deploy یا restart نشد. برای رعایت مرز ایمنی، Workerهایی که نامشان ارتباط روشن با VIRAN نداشت وارد بررسی محتوای Script، Binding یا Schedule نشدند.

### 38.2 Worker Scriptها

- فهرست API در این بررسی شش Worker Script برگرداند.
- در نام‌های قابل مشاهده، Worker مشخصی با نام `viran` یا نام آشکارا مرتبط با Admission Gate پیدا نشد.
- یک Script با شناسهٔ نام‌مانند غیرتوصیفی در فهرست وجود داشت؛ به دلیل نامشخص بودن مالکیت/پروژه، محتوای آن، Bindingها و Cron Schedule آن بررسی نشد.
- در نتیجه، از این فهرست نمی‌توان وجود Runtime فعال VIRAN را تأیید کرد؛ اما نبود آن نیز به‌طور قطعی اثبات نشده است، چون ممکن است نام‌گذاری غیرمستقیم یا منبع خارج از محدودهٔ مشاهده‌شده وجود داشته باشد.

### 38.3 D1 Databaseها

- فهرست API چهار D1 Database برگرداند.
- تنها نامی که آشکارا به VIRAN شباهت داشت `viran-d1-compat-test` بود؛ API برای آن `num_tables = 0` گزارش کرد.
- در فهرست بررسی‌شده، Database آشکارا production با نام VIRAN دیده نشد.
- این نتیجه فقط بر نام‌ها و metadata فهرست API تکیه دارد؛ وجود داده یا Database با نام غیرمرتبط را رد نمی‌کند و جایگزین بررسی دقیق bindingهای Worker شناخته‌شده نیست.

### 38.4 نتیجه و محدودیت

در لحظهٔ این بررسی، هیچ Worker یا D1 آشکارا production و قابل انتساب به VIRAN از روی نام و metadata فهرست‌شده شناسایی نشد. بنابراین:
- وضعیت استقرار Production برای VIRAN همچنان **تأییدنشده** است؛
- هیچ Schedule یا Queue خارجی به VIRAN نسبت داده نمی‌شود؛
- Worker ناشناخته یا منابع پروژه‌های دیگر بدون شناسایی صریح مالکیت بررسی نمی‌شوند؛
- برای ادامهٔ بررسی runtime، ابتدا باید نام دقیق Worker و Database متعلق به VIRAN از پیکربندی/مالکیت معتبر پروژه مشخص شود.

**مرز ایمنی:** تمام عملیات این بخش GET/list فقط‌خواندنی بود. هیچ تغییری در منابع Cloudflare، پروژه‌های دیگر، Workerها، D1ها، Cronها، Bindingها، Secretها یا Production انجام نشد. این بخش صرفاً مستندسازی ممیزی است و PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 39. تطبیق نام‌های مورد انتظار مخزن با فهرست واقعی Cloudflare (2026-12-26)

### 39.1 نام‌های تعریف‌شده در پیکربندی مخزن

در `wrangler.jsonc` شاخهٔ ممیزی:
- نام Worker اصلی `viran-worker-dev` است.
- تنها Environment تعریف‌شده `test` است و نام Worker آن `viran-worker-test` است.
- پنج D1 با نام‌های `viran-local-*-test` و شناسه‌های محلی placeholder تعریف شده‌اند.
- هیچ Environment تولیدی، شناسهٔ واقعی D1، یا binding عملیاتی Production در این فایل تعریف نشده است.
- سه Durable Object موجود در Environment تست شامل `QUOTA_LEDGER`، `PROVISIONER_REPLAY` و `CONNECTION_COORDINATOR` هستند؛ Admission Gate هنوز در این پیکربندی تعریف نشده است.

### 39.2 تطبیق با فهرست Cloudflare

در فهرست فقط‌خواندنی Account:
- شش Worker Script برگردانده شد: `41zf8ie8u5os`، `ai-cafe-platform`، `aicafebot`، `booking-admin`، `booking-ap` و `booking-page`.
- هیچ‌یک از نام‌های مورد انتظار `viran-worker-dev` یا `viran-worker-test` در فهرست Workerها وجود نداشت.
- چهار D1 Database برگردانده شد: `helal-ahmar-members-db`، `viran-d1-compat-test`، `booking-platform-db` و `41zf8ie8u5os-db`.
- `viran-d1-compat-test` تنها D1 با نام آشکارا مرتبط با VIRAN است و metadata فهرست برای آن `num_tables = 0` گزارش می‌کند. این مقدار صرفاً metadata پاسخ فهرست است و با query مستقیم schema تأیید نشده است.
- Worker با نام غیرتوصیفی `41zf8ie8u5os` و D1 هم‌نام آن به هیچ پروژه‌ای نسبت داده نمی‌شوند؛ محتوا، binding و schema آن‌ها بررسی نشده است.

### 39.3 نتیجهٔ تطبیق و اصلاح دامنهٔ ادعا

این تطبیق نشان می‌دهد پیکربندی فعلی مخزن، یک نام Worker توسعه و یک Environment تست دارد، اما هیچ‌کدام در فهرست Workerهای Account حاضر نیستند. بنابراین نمی‌توان نام Worker یا D1 تولیدی VIRAN را از پیکربندی فعلی استخراج و به یک منبع Cloudflare موجود نسبت داد. D1 با نام سازگاری نیز بر اساس metadata فهرست، جدول ثبت‌شده‌ای گزارش نکرده است.

این نتیجه **اثبات نمی‌کند** که منابع VIRAN در هیچ حساب یا پروژه‌ای وجود ندارند؛ فقط نشان می‌دهد در Account فهرست‌شده، تطبیق نام مستقیم بین پیکربندی حاضر و منابع مشاهده‌شده پیدا نشد. هیچ Worker یا D1 ناشناخته‌ای به‌عنوان منبع VIRAN فرض نمی‌شود.

### 39.4 ورودی لازم برای ادامهٔ امن

برای ادامهٔ بررسی runtime بدون خطر دست‌زدن به پروژه‌های دیگر، باید از خود پیکربندی/ثبت منابع پروژه یک تطبیق معتبر به دست آید: نام دقیق Worker تولیدی VIRAN و نام/شناسهٔ D1 متعلق به آن. تا قبل از این تطبیق، بررسی محتوای Workerهای ناشناس، bindingها، scheduleها یا schema دیتابیس‌های دیگر متوقف می‌ماند.

**مرز ایمنی:** فقط GET/list metadata برای فهرست منابع Cloudflare انجام شد. هیچ Worker، D1، DO، Binding، Secret، Cron، Queue، Deployment یا Production تغییر نکرد؛ هیچ محتوای منبع ناشناس خوانده نشد. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 40. استخراج نام‌های هدف از اسناد معماری و تفکیک طرح از استقرار واقعی (2026-12-26)

### 40.1 شواهد اسناد معماری

در نسخهٔ مبنای Source Snapshot، فایل `docs/architecture/cloudflare-infrastructure-plan.fa.md` در بخش «منابع پایه Production» این نام‌ها را به‌عنوان نام هدف/طرح ثبت کرده است:
- Worker کنترل: `viran-control-prod`
- D1 اصلی: `viran-core-prod`
- طرح معماری، یک Cloudflare Account مستقل برای VIRAN Production را نیز پیش‌بینی می‌کند.

همان سند تصریح می‌کند Production فقط پس از تصویب هزینه، ثبت Secretها و تأیید صریح Deploy قابل فعال‌سازی است و در وضعیت مستندشده هیچ Worker Production نباید Deploy شود. سند `cloudflare-worker-native-runtime.fa.md` نیز وضعیت اتصال شبکه، Provisioning، Credential و Production را غیرفعال توصیف می‌کند.

### 40.2 تطبیق با Account بررسی‌شده

نام‌های هدف `viran-control-prod` و `viran-core-prod` در فهرست منابع Account بررسی‌شده در بخش ۳۸/۳۹ دیده نشدند. با توجه به اینکه طرح، Account مستقل Production را پیش‌بینی کرده، نبود این نام‌ها در Account فعلی به‌تنهایی چیزی دربارهٔ Account مستقل Production ثابت نمی‌کند.

### 40.3 نتیجهٔ دقیق

اکنون دو نام هدف معماری برای جست‌وجوی مجاز و دقیق داریم، اما این نام‌ها **مدرک وجود منابع ساخته‌شده یا Deploy موفق نیستند**. در شواهد فعلی:
- نام‌های `viran-control-prod` و `viran-core-prod` از سند معماری استخراج شده‌اند، نه از فهرست واقعی Cloudflare؛
- پیکربندی Wrangler فعلی فقط `viran-worker-dev` و `viran-worker-test` را تعریف می‌کند؛
- هیچ شناسهٔ واقعی Production یا اتصال پیکربندی‌شده به Account مستقل Production در فایل Wrangler دیده نشده است؛
- وضعیت وجود Account مستقل Production و منابع داخل آن همچنان تأییدنشده است.

### 40.4 اقدام امن بعدی

نام‌های هدف برای تطبیق آینده مشخص شدند. تا وقتی Account مستقل Production به‌صورت معتبر و بدون ابهام در محدودهٔ مجاز مشخص نشده، هیچ Account دیگری، Worker ناشناس، D1 ناشناس، Binding، Secret یا محتوای Runtime بررسی نمی‌شود. پس از تعیین Account مالک Production، بررسی فقط‌خواندنی باید ابتدا با تطبیق دقیق نام‌های `viran-control-prod` و `viran-core-prod` آغاز شود.

**مرز ایمنی:** این بخش فقط از اسناد موجود مخزن و نتایج فهرست‌خوانی قبلی استفاده می‌کند. هیچ Account، Worker، D1، DO، Binding، Secret، Cron، Queue یا Production تغییر نکرده است. PR108 همچنان Draft/open/unmerged باقی می‌ماند.


## 41. بررسی فهرست Accountهای Cloudflare قابل‌دسترسی (2026-12-26)

### 41.1 نتیجهٔ فهرست‌خوانی حساب‌ها

درخواست فقط‌خواندنی `GET /accounts` با صفحه‌بندی انجام شد. پاسخ، یک Account قابل‌دسترسی برای اتصال فعلی Cloudflare نشان داد:
- نام نمایشی: `Mfeyziaz@gmail.com's Account`
- نوع: `standard`

هیچ Account دوم در فهرست قابل‌دسترسی این اتصال برنگشت.

### 41.2 تفسیر محدود و دقیق

این نتیجه فقط ثابت می‌کند اتصال فعلی Cloudflare در این نشست، یک Account را برای فهرست‌خوانی در اختیار گذاشته است. این نتیجه ثابت نمی‌کند که:
- حساب مستقل Production که در سند معماری پیش‌بینی شده هرگز ساخته نشده؛
- حساب دیگری در Cloudflare کاربر وجود ندارد؛
- حساب دیگر با اتصال/مجوز دیگری قابل‌دسترسی نیست.

در نتیجه، نام‌های هدف `viran-control-prod` و `viran-core-prod` هنوز به یک Account واقعی منتسب نشده‌اند. چون تنها Account قابل‌دسترسی همان حساب قبلاً بررسی‌شده است و نام‌های هدف در آن دیده نشدند، هیچ جست‌وجوی گسترده‌تر روی منابع ناشناس انجام نمی‌شود.

### 41.3 گام لازم برای ادامه

برای اثبات وجود یا عدم وجود منابع هدف در Account مستقل Production، لازم است آن Account به‌صورت مجاز به اتصال Cloudflare در دسترس قرار گیرد یا شناسه/نام آن از یک مرجع قابل‌اعتماد پروژه تأیید شود. پس از دسترسی، فقط جست‌وجوی دقیق دو نام `viran-control-prod` و `viran-core-prod` انجام خواهد شد.

**مرز ایمنی:** فقط `GET /accounts` با صفحه‌بندی اجرا شد. هیچ Account، Worker، D1، DO، Binding، Secret، Cron، Queue یا Deployment تغییر نکرد؛ هیچ Account یا منبع ناشناسی حدس زده یا بررسی محتوایی نشد. PR108 همچنان Draft/open/unmerged باقی می‌ماند.
