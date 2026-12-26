# Stage D3 — Admission Gate decision log: G3

**Status:** Approved by the project owner on 2026-12-26  
**Scope:** Architecture decision only; implementation is not authorized by this record.

## Decision

Adopt the following ordered admission sequence:

1. Authenticate the customer/request and read the authoritative D1 commercial and routing state.
2. Persist or load the immutable, versioned Grant policy/admission snapshot. Retries must reuse the exact persisted snapshot and timestamps.
3. Ensure Quota Ledger provisioning/reconciliation for the Subscription. This pre-ticket step must be idempotent and must not create a connection-specific Quota Session or Byte Grant.
4. Prepare the destination TCP socket and Relay bridge without forwarding customer payload.
5. Obtain the Admission Gate ticket, validating the current Subscription admission revision and Assignment binding.
6. Only after the Gate ticket is accepted, reserve the Connection Coordinator and create the connection-specific Quota Session and first Byte Grant.
7. Read back and verify the Coordinator reservation/activation and the positive Grant, with matching immutable connection identity.
8. Complete the Gate ticket using authoritative readback.
9. Only after the Gate ticket is complete and all admission components agree may Relay start and customer payload be forwarded.

## Safety and recovery invariants

- No Coordinator reservation, connection-specific Quota Session, Byte Grant, Relay start, or payload forwarding before the Gate ticket.
- Ledger provisioning before the ticket is permitted only as an idempotent infrastructure preparation step; it must not allocate connection quota or create a connection Session/Grant.
- Socket/bridge preparation before the ticket carries no customer payload. If Gate admission is rejected, close the prepared socket/bridge safely.
- Unknown cross-DO outcomes remain uncertain. Retry with the same deterministic command IDs and exact payloads, then perform authoritative readback; never infer success or release resources from elapsed time.
- Gate ticket completion requires verified Coordinator and Grant state. A positive Grant is sufficient under the previously approved Allow partial policy; no minimum threshold is introduced.
- Preserve Model A: one Grant per connection, with no in-connection renewal.
- Existing terminal settlement, Coordinator slot release, and unresolved reservation handling remain governed by their separate evidence requirements. This decision does not authorize timeout-based settlement or release.

## Separation of responsibilities

- Admission Gate: serializes new-admission authorization against Subscription lifecycle changes.
- Connection Coordinator: owns per-Worker connection-slot state.
- Quota Ledger: owns per-Subscription quota Session and Grant accounting.
- D1: remains the commercial and routing state source, with the approved monotonic `subscriptionAdmissionRevision`.

## Explicitly out of scope

This approval does not choose numeric Grant size/TTL/safety margin, pending deadlines, retry/backoff limits, unresolved-reservation retention or writeoff policy. It does not authorize runtime implementation, SQL/DDL, migrations, Durable Object bindings, secrets, routes, webhooks, schedulers, Cloudflare resources, deployment, production activation, or PR merge.

## Approval history

- G1 approved: dedicated per-Subscription Admission Gate as the admission serialization boundary.
- G2 approved: monotonic `subscriptionAdmissionRevision` for authorization-relevant changes only.
- G3 approved: ordered admission sequence recorded in this document.
