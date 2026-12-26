# Admission Gate Decision G6 — Existing Connection Lifecycle

**Status:** Approved by the project owner on 2026-12-26.

## Decision

1. Closing a per-Subscription Admission Gate blocks **new connections only**. It does not, by itself, terminate existing Relay connections.
2. Existing connections are managed through a lifecycle separate from Admission Gate closure.
3. The system must define explicit existing-connection behavior for each relevant cause, including Subscription suspension, Subscription cancellation, Worker failure, and Worker failover. These causes must not be treated as interchangeable without an approved policy.
4. Gate closure alone is never evidence that a Grant has been settled, a quota reservation released, or a Connection Coordinator slot freed.
5. Grant settlement, quota-reservation release, and Coordinator slot release require their own valid, authoritative terminal evidence and their respective state transitions.
6. Ambiguous or unknown outcomes remain fail-closed. No timeout, Gate closure, local socket/WebSocket close request, or administrative lifecycle label may be substituted for the required terminal evidence.

## Component boundaries

- **Admission Gate:** serializes authorization for new connections and coordinated lifecycle changes affecting future admission.
- **Existing Relay / Grant:** continues under its separately defined connection and terminal-evidence protocol.
- **Quota Ledger:** remains authoritative for Grant and quota accounting; Gate state does not mutate its balances.
- **Connection Coordinator:** retains occupancy until its own valid close/abort transition is confirmed.
- **Lifecycle orchestrator:** coordinates cause-specific actions without conflating Gate closure with existing-connection termination or settlement.

## Required implementation constraints

- Every lifecycle cause must identify whether existing connections continue, are asked to terminate, or are revoked through a separately specified evidence-backed flow. This decision does not silently choose one universal behavior for all causes.
- A request to terminate an existing connection is not proof that termination completed.
- Grant settlement and Coordinator release remain separate durable transitions; success of one does not imply success of the other.
- Unknown cross-component outcomes require deterministic replay and authoritative readback. They must not be resolved by guessing or elapsed time.
- Tests must cover each lifecycle cause, races with admission, lost responses, partial completion, Grant settlement without Coordinator release, and Gate closure while an existing connection remains active.

## Scope and non-authorization

This is an architecture decision only. It does not authorize implementation, SQL/DDL, migrations, Durable Object bindings, secrets, routes, webhooks, schedulers, Cloudflare resources, deployment, production activation, or PR merge.

Existing approvals remain unchanged: Model A (one Grant per connection, no in-connection renewal) and Allow partial (a positive partial Grant may start Relay; no minimum threshold).
