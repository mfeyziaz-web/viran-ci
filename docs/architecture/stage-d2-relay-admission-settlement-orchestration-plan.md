# Stage D2 Relay admission and settlement orchestration plan

## Status and scope

This document plans the next offline implementation slice after the prepared quota-gated bridge and its terminal-boundary tests.

It is a design/implementation plan only. It does not add a public route, connect customer traffic, change Cloudflare bindings, create or modify Cloudflare resources, deploy a Worker, configure a webhook or cron, add secrets, or run live network probes. All PRs remain Draft/open/unmerged.

## Verified current boundary

The current implementation has three separate pieces:

1. `admitConnection` in `connection-admission-saga.ts` coordinates Coordinator reserve, Quota Ledger session/first-grant admission, then Coordinator activation. It never starts Relay.
2. `createPreparedWebSocketTcpBridge` prepares bounded transport queues and starts only when its caller supplies a `VerifiedRelayByteGrant`. It has no Coordinator or Quota Ledger authority and does not settle usage or release a connection slot.
3. `ConnectionCoordinatorDO` and `QuotaLedgerDO` expose the required internal methods, but there is no orchestrator composing their runtime stubs with the prepared bridge and no public ingress route.

The admission saga's quota grant contains both `requestedBytes` and `grantedBytes`. Relay's byte limit MUST be `grantedBytes`, never `requestedBytes`; the former is the amount actually reserved by the Quota Ledger.

## Required orchestration contract

Introduce an offline-testable orchestration service with narrow ports for:

- Coordinator: reserve/activate/read connection; begin close; confirm close; mark uncertain.
- Quota Ledger: admit session; authoritative state read; settle grant; mark grant uncertain.
- Prepared Relay factory: prepare transport, start with a locally constructed grant, await terminal result.
- Clock/ID sources: injected deterministic values for tests; production defaults are not introduced in this slice.

The service must not accept a caller-created `VerifiedRelayByteGrant`. It constructs that value internally only after admission and authoritative readback.

## Start barrier

The sequence is strictly:

1. Validate the authenticated connection identity and the already-resolved internal Worker/Assignment/Subscription association supplied by the future caller. This slice does not implement authentication or allocation.
2. Prepare the bridge. Preparation may install bounded listeners, but must not read or forward payload.
3. Run `admitConnection` with deterministic request/command IDs and the same immutable request on retries.
4. Read Coordinator and Quota Ledger state again after activation.
5. Require Coordinator state `active`, matching Worker/Assignment/Subscription/Session/connection/fencing identity, and a matching active Quota Session plus open first Byte Grant.
6. Validate the exact grant identity, sequence, lease timestamps, and positive safe `grantedBytes`.
7. Construct the bridge grant with `limitBytes = grantedBytes` and start the bridge.
8. Only after successful start may either pump forward bytes.

Any missing, stale, mismatched, uncertain, or unreadable state fails closed. Never infer admission from a successful RPC response alone. A bridge-start failure after Coordinator activation must not silently release capacity; reconcile to a safe close/uncertain state.

## Terminal accounting and lifecycle

The bridge's local byte reservations are conservative accounting, not proof that the remote peer received every byte. They must never be refunded locally.

- A clean terminal result with reliable in-lease observation time may be submitted once to `QuotaLedgerDO.settleGrant`, using a deterministic report ID and exact up/down counters.
- Settlement must use `grantedBytes` as the hard upper bound; the Quota Ledger remains authoritative.
- If the bridge reports an ambiguous transport outcome, or terminal evidence/time cannot be trusted, mark the grant/session uncertain and keep the Coordinator occupied/uncertain. Do not settle guessed usage, refund reserved bytes, or free the connection slot.
- Settlement response loss is reconciled by reading the exact report/grant identity and retrying the same report ID and exact payload. A different payload under the same ID is a conflict.
- A successful usage settlement does not itself prove the Relay connection is closed.
- Coordinator closure is a separate sequence: begin close, then confirm close only with explicit Relay-close evidence. A local close request, TCP EOF, quota exhaustion, timeout, or generic transport error alone is not proof of peer closure.
- The current bridge close handler treats every WebSocket close event alike and does not expose close code/cleanliness. Before using it as close evidence, extend the transport contract and tests to distinguish a clean peer close from abnormal/uncertain closure. Abnormal closure must remain occupied/uncertain.
- Do not use a generated evidence string as a substitute for observed close evidence. The orchestration must preserve the actual close observation and bind it to connection ID and fencing token.

## Retry, replay, and uncertainty

- Retries reuse the same admission request, command IDs, report ID, and immutable payload.
- Unknown results trigger authoritative readback; never guess whether Coordinator activation, grant admission, settlement, or close confirmation committed.
- Stale fencing tokens cannot start a bridge, settle a different connection, or close a newer Coordinator record.
- A grant/session identity conflict, duplicate report with different counters, stale/future timestamps, grant expiry, or mismatch between Relay counters and grant identity fails closed.
- No second grant is issued by this slice. The existing MVP admits one first grant per session. Grant renewal is a separate future design.
- An uncertain grant retains reservation until a later reconciliation policy proves a safe outcome; this slice must not invent a refund path.

## Offline implementation stages

### D2-A: transport close evidence contract

- Extend the Relay WebSocket close observation with close code and `wasClean` (or an equivalent explicit normalized result).
- Distinguish clean peer close from abnormal/uncertain close and locally initiated close.
- Add deterministic tests for clean close, abnormal close, local close, TCP EOF, and close racing with a transport error.
- Keep the bridge independent of Coordinator/Quota DOs.

### D2-B: orchestration service and authoritative start barrier

- Add typed ports and a pure orchestration boundary around the existing admission saga and prepared bridge.
- Re-read Coordinator and Quota Ledger after activation.
- Construct the grant only from the authoritative matching Byte Grant, with `limitBytes = grantedBytes`.
- Test identity mismatch, inactive session, non-open grant, grant sequence/timestamp mismatch, partial admission, lost RPC responses, replay, and bridge start rejection.
- Prove no payload is forwarded before all checks pass.

### D2-C: settlement and close reconciliation

- Add exact, idempotent usage settlement for clean terminal observations.
- Mark uncertain on ambiguous transport outcomes; preserve quota reservation and occupied Coordinator state.
- Confirm Coordinator close only from clean peer-close evidence bound to the exact connection/fencing identity.
- Test report replay/conflict, settlement response loss, close response loss, stale fencing token, and no premature capacity release.

## Acceptance criteria

- The bridge cannot start from caller-supplied or stale grant data.
- The shared byte budget never exceeds the Quota Ledger's actual `grantedBytes`.
- No byte is forwarded before Coordinator active + exact Quota Session/Grant readback.
- Every terminal path is either settled with exact counters or explicitly uncertain; no guessed refunds.
- Coordinator slots are released only after the explicit clean close confirmation path.
- All orchestration tests are offline and deterministic.
- Existing Worker typecheck, runtime, SQLite, migration, and deployment-blocked checks remain green.
- No public VLESS/WebSocket route or production operation is added.

## Explicitly out of scope

Authentication/credential parsing, Worker allocation, resource-demand profile enforcement, public routing, TCP destination policy changes, Cloudflare API calls, live Relay traffic, additional byte-grant issuance, migrations, bindings, secrets, deployment, Telegram changes, and production activation.
