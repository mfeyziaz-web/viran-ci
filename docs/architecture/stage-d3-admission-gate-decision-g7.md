# Admission Gate Decision G7 — Trusted Internal RPC Security

**Status: Approved by project owner — 2026-12-26**

This document records the approved G7 architecture decision. It authorizes documentation only, not implementation.

## Decision

All internal communication with the Admission Gate, Connection Coordinator, and Quota Ledger must enforce a trusted service-to-service security boundary.

1. **Caller identity and operation authorization**
   - Every internal command must authenticate the calling service identity.
   - Authorization is evaluated for the specific operation and target resource; possession of an identifier, route name, or shared network location is not sufficient.
   - The receiving boundary rejects unknown, unauthenticated, or unauthorized callers.

2. **Command integrity and replay protection**
   - Commands carry stable unique command IDs and are idempotent.
   - The receiver validates the complete command payload against the command ID; reuse of an ID with changed content is rejected.
   - Payloads are schema-validated and bound to the intended resource and operation.
   - Fencing generations/tokens prevent stale callers or commands from mutating newer state.
   - Retries reuse the same command ID and exact payload; unknown outcomes require authoritative readback, not a newly invented command.

3. **Auditability without secret disclosure**
   - Sensitive operations produce auditable records sufficient to identify the caller, operation, target, command ID, outcome, and relevant correlation identifiers.
   - Logs and audit records must not contain secrets, credential plaintext, UUID credential values, or credential contents.
   - Audit data must not become an alternate path for exposing authentication material.

4. **No public direct access**
   - Public routes, customers, and Telegram bot interfaces must not invoke internal Gate, Coordinator, or Ledger commands directly.
   - Public-facing handlers may call only explicitly authorized internal orchestration paths.
   - Internal resource release, Grant settlement, and Coordinator close operations remain behind their evidence-verification boundaries and are never exposed as user/admin force-release commands.

5. **Fail-closed behavior**
   - Authentication, authorization, payload validation, replay, or fencing failures reject the command.
   - Ambiguous results remain uncertain and are reconciled by deterministic replay and authoritative readback.
   - No timeout, caller assertion, or public/admin request alone authorizes settlement or capacity release.

## Scope and compatibility

- G7 applies to internal RPC and command boundaries for the Admission Gate, Connection Coordinator, and Quota Ledger.
- It complements G1–G6; it does not change their serialization, lifecycle, admission ordering, or existing-connection decisions.
- Model A (one Grant per connection, no in-connection renewal) and Allow partial remain unchanged.
- Grant settlement, quota reservation release, and Coordinator slot release still require their own valid terminal evidence.

## Security test requirements

Before implementation is considered ready, tests must cover:
- unauthenticated and unauthorized caller rejection for every command family;
- operation/target authorization boundaries and cross-Subscription/Worker isolation;
- same command ID with identical payload replay, and changed-payload conflict;
- duplicate, delayed, and stale-fenced commands;
- malformed/unknown fields and invalid schema versions;
- secret/credential redaction in logs, errors, traces, and audit records;
- public route and Telegram handler attempts to reach internal commands;
- lost responses, unknown outcomes, deterministic retry, and authoritative readback;
- unauthorized attempts to settle Grants, close Coordinators, or release reservations.

## Explicit non-authorization

This decision is architectural documentation only. It does **not** authorize runtime implementation, SQL/DDL, migrations, Durable Object bindings or exports, secrets, public routes, Telegram webhook changes, schedulers, Cloudflare resources, deployment, production activation, or PR merge. All PRs remain Draft/open/unmerged.
