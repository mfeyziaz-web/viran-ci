# Stage D3: Relay uncertain terminal reconciliation audit

## Scope and reviewed head

This audit reviews the Relay terminal path after PR81, against base commit `14547d75e1be40177bca0d4fb2c77f896a8163a9`.

Reviewed implementation:
- `src/providers/worker-native/relay-terminal-orchestrator.ts`
- `src/providers/worker-native/prepared-websocket-tcp-bridge.ts`
- `src/providers/worker-native/quota-ledger-model.ts`
- `src/providers/worker-native/quota-ledger-do.ts`
- `src/providers/worker-native/connection-coordinator-model.ts`
- `src/providers/worker-native/connection-coordinator-do.ts`
- `src/services/quota-ledger-outbox-dispatcher.ts`
- `src/services/quota-ledger-outbox-projection.ts`
- `src/services/quota-outbox-scheduler.ts`

This is a code-path audit, not a production or live-edge test.

## Current behavior

### 1. Terminal orchestrator

`settleAndCloseRelay` accepts only a started, non-uncertain Relay result with reason `websocket_clean_peer_close`, matching connection ID and fencing token, close classification `clean_peer_close`, code 1000, `wasClean === true`, and internally consistent directional byte totals.

If that predicate fails, it calls `markGrantUncertain(grantId)` and returns uncertain. It does not settle the Grant and does not issue a Coordinator close command.

For an accepted peer-close result, it:
1. reads and verifies the exact Coordinator connection identity;
2. derives deterministic report and close command IDs;
3. settles the Grant;
4. reads the Quota Ledger back and verifies the exact settlement report;
5. transitions Coordinator through closing;
6. confirms close and reads back the authoritative closed record.

The quota settlement and Coordinator close are separate durable transitions. A failure after quota settlement but before Coordinator close leaves a settled Grant and a retained Coordinator slot; replay can verify the prior report and continue the close path only when the same acceptable terminal evidence is available.

### 2. Quota Ledger uncertainty is recoverable only with a valid report

The model has Grant states `open`, `uncertain`, and `settled`; Session states `active`, `uncertain`, `closed`, and `revoked`.

`markByteGrantUncertain` changes an unsettled Grant and its Session to uncertain but does not reduce `reservedBytes`.

A notable existing recovery capability: `settleByteGrant` does not reject a Grant merely because its status is `uncertain`. It can settle that Grant if a report:
- has a valid, idempotent report identity;
- has directional byte counts within the Grant;
- has `observedAtMs` inside the original Grant lease;
- has `settledAtMs` no later than the existing reporting cutoff;
- passes the ledger reservation and accounting invariants.

On successful settlement, the reserved Grant amount is removed, actual reported bytes become consumed, and an uncertain Session becomes closed.

This is not a license to invent a report. Current Relay bridge counters represent bytes reserved before forwarding, and Workers WebSocket `send()` has no peer-delivery acknowledgement. Those counters are not an authoritative reconciliation source for ambiguous transport outcomes.

### 3. Coordinator uncertainty retains the slot

`connectionOccupiesSlot` returns true for every state except `closed` and `aborted`. In particular, `uncertain`, `revoked`, and `closing` all retain occupancy.

`markConnectionUncertain` is allowed only from active or closing after the Coordinator lease has expired. It changes state to uncertain; it does not release the slot.

`beginConnectionClose` can transition an uncertain record to closing, but `confirmConnectionClose` then accepts a close evidence ID and fencing token. The model validates state and identity fields, not the underlying runtime proof. Therefore this command must remain behind a trusted internal evidence-verification boundary. It must not be exposed as a public/admin force-release operation.

Pending-only abort remains separate: `abortPendingConnection` requires pending state and the internal `relayHandoff: "not_started"` assertion. It cannot be reused for a connection that may have handed off payload.

### 4. Outbox projection is not terminal reconciliation

The Quota Ledger Outbox records Grant issuance, settlement, uncertainty, and revocation. The dispatcher projects these events to D1 with idempotent dispositions and acknowledges the DO event only after the downstream transaction is committed.

The current projection maps `grant.uncertain` to a D1 lease with `reporting_state = 'uncertain'` while keeping `reservation_state = 'held'`. This preserves the financial hold; it does not prove delivery, produce a usage report, close the Coordinator record, or release a connection slot.

The quota outbox scheduler is an internal bounded dispatcher for those events. The reviewed dispatcher documentation states that no route, alarm, or cron currently invokes it. In any case, this scheduler is not a Relay terminal reconciliation worker.

## Recovery matrix

| Observed state | Safe current action | Not justified |
|---|---|---|
| Grant open, transport outcome ambiguous | Mark Grant uncertain; retain reservation | Guess usage or release reserved bytes |
| Grant uncertain, authoritative in-window report exists | Settle idempotently and verify exact readback | Derive report from reservation counters or WebSocket close metadata |
| Grant uncertain, no authoritative report | Keep uncertain and reserved; preserve evidence | Refund or expire the reservation automatically |
| Coordinator active/closing, no terminal proof | Retain occupied slot; wait for evidence/reconciliation | Force `closed` or `aborted` |
| Coordinator lease expired | Mark uncertain under the existing lease-expiry rule | Treat lease expiry as proof that all transport I/O stopped |
| Coordinator uncertain with independently verified terminal proof | Trusted internal process may begin close, confirm close, and verify readback | Expose raw `confirmClose` as a user/admin action |
| Coordinator pending and Relay handoff definitely not started | Existing pending abort path | Apply pending abort after Relay handoff may have started |

## Gaps before implementing reconciliation

1. **No authoritative byte source for ambiguous delivery.** The current bridge does not expose a counter that proves end-to-end delivered bytes. A reconciliation service cannot turn reserved-byte counters into usage truth.
2. **No independent terminal proof contract.** Local close, close metadata, pump settlement, cancellation/abort initiation, and `bufferedAmount` do not establish that all previously accepted payload was delivered or that the transport can no longer deliver.
3. **No bounded retention/expiry policy for unresolved reservations.** The existing 600,000 ms reporting cutoff bounds ordinary report acceptance; it is not an approved policy for refunding or force-settling uncertain grants.
4. **No Coordinator slot-release reconciler.** The reviewed scheduler dispatches quota outbox events, not connection terminal proofs. There is no safe automatic path to release a slot based solely on elapsed time.
5. **No operator decision contract for irrecoverable uncertainty.** Any write-off, full-grant consumption, customer credit, or manual release requires a separately approved accounting and evidence policy.

## Required safety boundary

Keep two independently verified outcomes:
- **Grant disposition:** a trusted final usage report or a separately approved accounting write-off policy, with idempotent D1/DO readback.
- **Connection disposition:** proof that Relay cannot accept or deliver further payload, bound to connection ID, Worker, Assignment, Subscription, Session, Grant, fencing token, source instance, measurement epoch, and a terminal operation ID; then Coordinator closing/closed readback.

One outcome must not imply the other. A settled Grant does not by itself prove a connection slot is safe to release; a closed Coordinator record does not by itself prove the correct usage amount.

## Decision

Do not implement automatic timeout-based settlement, reservation release, or Coordinator slot release in this stage. Preserve fail-closed uncertainty until an authoritative usage source, terminal proof, and separately approved unresolved-balance policy exist.

## Explicit non-goals

- No runtime code, SQL schema, migration, D1 projection, or acceptance predicate changes.
- No new numeric timeouts, Grant sizes, TTLs, or financial write-off rules.
- No public/admin force-release command.
- No route, binding, secret, Cloudflare resource, webhook, cron, alarm, or deployment changes.
