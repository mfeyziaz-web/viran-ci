# Stage D2-C terminal settlement and close contract audit

## Scope

This is an offline source audit for the next Relay terminal-orchestration slice. It makes no production changes and does not connect the bridge to customer traffic.

## Existing Quota Ledger behavior

The pure quota model and `QuotaLedgerDO` expose these relevant operations:

- `settleByteGrant` / `settleGrant` accept grant ID, report ID, upload bytes, download bytes, and observed time.
- The total is computed as upload + download and must be a safe integer no greater than the grant's actual `grantedBytes`.
- Reports are bound to a grant and report ID. Exact replay succeeds; reusing the report ID with changed grant/counters/timestamps conflicts.
- Settlement requires the observation time to fall inside the grant issue/expiry window and settlement to occur before the reporting cutoff.
- The DO preserves the original `settledAtMs` when a report ID is replayed, so retries must reuse the exact report ID and payload.
- Settlement releases the grant's reserved bytes and adds actual reported bytes to consumed bytes.
- Settling an uncertain grant closes its session in the pure model. The DO writes the transition and outbox event transactionally.
- `markGrantUncertain` marks the grant and its session uncertain without releasing the grant reservation.

Important boundary: bridge byte counters are local conservative reservations, not proof of delivery. The only settlement source is the terminal bridge result after the bridge has stopped and no more payload can be forwarded. Do not settle a running bridge.

## Existing Coordinator behavior

The Coordinator exposes `beginClose`, `confirmClose`, `getConnection`, and `markUncertain`.

- `beginConnectionClose` checks connection ID and fencing token, rejects pending/revoked/closed/already-closing records, and transitions an eligible record to `closing`.
- `confirmConnectionClose` stores a close evidence ID and timestamp, but the current pure model does not require the record to already be in `closing`; it can confirm from other non-pending states. This is a lifecycle invariant gap to fix before terminal orchestration relies on the API.
- `markConnectionUncertain` only accepts active/closing records after their Coordinator lease has expired. It is not a suitable immediate transition for a live ambiguous transport. Until a separately designed uncertain transition is added, ambiguous Relay outcomes must leave the Coordinator occupied and must not invoke close confirmation.
- The Coordinator's slot accounting treats only terminal `closed` or `aborted` states as released; active, closing, uncertain, and revoked remain occupied.

## Required D2-C orchestration sequence

### Clean peer close

1. Await the prepared bridge's terminal promise. Do not start settlement until the bridge is stopped.
2. Require `reason === "websocket_clean_peer_close"`, `uncertain === false`, and non-null close evidence classified `clean_peer_close`.
3. Re-read the Coordinator record and verify active/closing state, exact connection ID, Worker, Assignment, Subscription, Quota Session, source instance, measurement epoch, and fencing token.
4. Re-read Quota Ledger and verify exact active Subscription, Session, and open/uncertain grant identity. Confirm bridge result grant ID matches the expected first grant.
5. Derive a deterministic report ID from immutable connection/grant identity. Persist/reuse the exact payload: report ID, grant ID, bytesUp, bytesDown, observedAtMs. Do not vary the payload on retry.
6. Call `settleGrant`. On timeout/unknown response, read authoritative Ledger state/report and retry the same exact report. Never invent a new report ID for the same terminal result.
7. Only after exact settlement is read back, call Coordinator `beginClose` with the same connection/fencing identity.
8. Call `confirmClose` only after a strict Coordinator readback shows `closing` and the close evidence is still bound to the same connection ID/fencing token.
9. Verify final Coordinator state `closed`, same evidence ID and fencing token. This is the only point at which the Coordinator slot is released.

### Ambiguous or abnormal terminal

For abnormal WebSocket close, TCP EOF, WebSocket error, transport error, quota/expiry termination without clean peer-close evidence, or unknown terminal outcome:

- do not confirm Coordinator close;
- do not free Coordinator capacity;
- do not refund reserved bytes;
- mark the exact Byte Grant uncertain when the Ledger is reachable;
- retain the connection as occupied for reconciliation;
- if the uncertain-mark response is lost, read back and retry idempotently.

A clean close event that races after an earlier transport error must not override the earlier uncertain terminal result. The bridge's terminal result is authoritative for selecting the path.

## Deterministic identity and replay

The terminal orchestrator must bind all commands and reports to:

- connection ID and Coordinator fencing token;
- Worker ID and Assignment ID;
- Subscription ID and Quota Session ID;
- source instance and measurement epoch;
- Byte Grant ID and sequence;
- terminal reason, exact byte counters, and close observation timestamp.

Use stable command IDs and payload hashes for Coordinator mutations. The report ID must be deterministically derived from the exact immutable identity, not from retry time or random values. A conflicting report payload is a hard conflict, not a reason to overwrite.

## Required code changes before D2-C integration

1. Tighten `confirmConnectionClose` so first-time confirmation requires `state === "closing"`. Preserve exact idempotent replay for an already closed record with the same evidence ID and fencing token.
2. Add model and Durable Object tests for confirmation from active, uncertain, revoked, pending, and closing states; only closing should transition to closed.
3. Add a readback/reconciliation contract for settlement response loss. A report ID collision with different counters or observation time must remain a conflict.
4. Add terminal orchestrator tests for clean close, duplicate exact settlement, settlement response loss, report conflict, stale fencing, begin-close response loss, confirm-close response loss, and no slot release before final readback.
5. Ensure uncertain outcomes retain reserved bytes and Coordinator occupancy.
6. Keep public routing, live Cloudflare resources, deployment, secrets, migrations, and production activation out of scope unless separately approved.

## Explicit non-goals

This audit does not add a second Byte Grant, quota renewal, a general reconciliation scheduler, a public VLESS/WebSocket route, live traffic, Cloudflare resource provisioning, Worker allocation, D1 commerce integration, or Telegram changes.
