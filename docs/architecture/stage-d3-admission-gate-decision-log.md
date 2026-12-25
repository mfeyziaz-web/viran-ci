# Stage D3 — Admission Gate Decision Log

## Decision G1 — Approved

**Status:** Approved by the project owner on 2026-12-26.

Adopt one dedicated Admission Gate Durable Object per Subscription as the authoritative serialization boundary for **new connection admission** and coordinated Subscription lifecycle changes that affect admission authorization.

### Component boundaries

- **Admission Gate (per Subscription):** serializes admission tickets and authorization-relevant lifecycle transitions for that Subscription.
- **Connection Coordinator (per Worker):** continues to own concurrent connection-slot state and connection close lifecycle.
- **Quota Ledger (per Subscription):** continues to own quota Sessions, Byte Grants, usage accounting and settlement state.
- **D1:** remains the commercial record and stores the durable projections/revisions and admission snapshots defined by the separately reviewed design.

The Gate does not replace the Coordinator or Quota Ledger. Closing the Gate does not, by itself, close existing connections, settle Grants, release quota reservations, or release Coordinator slots. Those remain separate evidence-backed workflows.

### Scope and safety

This approval selects the architecture only. It does **not** authorize implementation or operational changes. In particular, it does not authorize runtime code, SQL/DDL, migrations, Durable Object bindings or migrations, secrets, routes, webhooks, schedulers, Cloudflare resources, deployment, production activation, or PR merge.

All other ADR decisions G2–G7 remain proposed and unapproved until separately confirmed.

## Remaining decisions

- **G2 — Subscription authorization revision:** pending.
- **G3 — Admission ordering and ticket semantics:** pending.
- **G4 — Lifecycle transition protocol:** pending.
- **G5 — Worker terminal-health fan-out and trigger redesign:** pending.
- **G6 — Existing-connection behavior after lifecycle changes:** pending.
- **G7 — Trusted internal Gate RPC boundary:** pending.

Previously approved decisions remain unchanged:
- Model A: one Grant per connection; no in-connection renewal.
- Allow partial: a positive partial Grant may start Relay; no minimum-grant threshold unless separately approved.
- Unknown outcomes remain uncertain; no timeout-based settlement or capacity/slot release.
