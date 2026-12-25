# Stage D2-B Relay admission and authoritative start barrier

## Status and scope

This change adds an offline-testable orchestration service that composes the existing Connection Admission Saga with authoritative Coordinator and Quota Ledger readbacks, then starts the prepared Relay bridge.

It does not settle usage, close Coordinator records, release capacity, create another Byte Grant, add a public route, connect customer traffic, or perform live Cloudflare operations.

## Required sequence

1. Run the existing deterministic `admitConnection` saga with the immutable admission request.
2. If the saga rejects, aborts, or returns uncertain, do not start Relay.
3. After an admitted result, independently read the Coordinator connection and Quota Ledger state.
4. Require the Coordinator record to be `active`, with exact connection, Worker, Assignment, Subscription, Quota Session, source instance, measurement epoch, and fencing token identity. Its lease must still be live.
5. Require an active Quota Ledger for the exact Subscription, an active Session with matching Assignment/Worker/source/epoch, and the exact first Byte Grant in `open` state.
6. Require the expected grant sequence and immutable request/timestamp fields, positive safe `grantedBytes`, and an unexpired grant whose expiry does not exceed the Coordinator lease.
7. Construct the internal bridge grant from those readbacks. Its `limitBytes` is exactly `grantedBytes`, never `requestedBytes`.
8. Start the prepared bridge. Only the bridge's successful start opens the two forwarding pumps.

No successful RPC response alone is treated as proof of the current state. Unknown readback, stale fencing, identity mismatch, expired lease/grant, inactive session, non-open grant, or bridge-start rejection fails closed.

## Full identity binding

The Relay grant/budget identity now includes:

- Subscription ID;
- Quota Session ID and Byte Grant ID/sequence;
- Worker ID and Assignment ID;
- source instance and measurement epoch;
- connection ID;
- Coordinator fencing token.

The prepared bridge validates Subscription and fencing identity as well as the existing fields. The shared byte budget carries the same identity. Grant replay fingerprinting uses a fixed JSON tuple rather than delimiter concatenation.

Close evidence is bound to the connection ID and fencing token observed by the prepared bridge. A future terminal orchestrator must still compare those values to authoritative Coordinator readback before confirming close.

## Failure behavior

- Saga rejection or abort: return rejected; do not start.
- Saga uncertainty: return uncertain; do not start.
- Coordinator/Quota readback unavailable or inconsistent: return uncertain; do not start.
- Grant expired between admission and readback: return uncertain; do not start.
- Bridge start rejects after Coordinator activation: return uncertain and leave Coordinator occupied. Do not run pending abort or release capacity.
- No local compensation or guessed refund is attempted after activation.

## Offline acceptance tests

Tests prove that:

- a matching Coordinator and Quota Ledger readback starts Relay;
- the bridge limit uses actual `grantedBytes` when it is less than `requestedBytes`;
- a stale Coordinator fencing token prevents start;
- a non-open grant prevents start;
- a grant expiring between admission and readback prevents start;
- a bridge-start rejection leaves the Coordinator active/occupied.

## Explicitly out of scope

Usage settlement, terminal report IDs, uncertain-grant reconciliation, Coordinator begin/confirm close, connection slot release, authentication, Worker allocation, resource reservation, public VLESS/WebSocket routing, migrations, production bindings, secrets, Cloudflare resources, deployment, Telegram changes, and production activation.
