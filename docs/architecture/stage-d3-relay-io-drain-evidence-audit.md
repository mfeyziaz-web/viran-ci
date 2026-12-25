# Stage D3: Relay I/O drain and terminal evidence audit

## Scope

This is a read-only architecture audit of the Worker-native Relay bridge and its tests at the PR78 parent revision. It evaluates whether the bridge's terminal result proves that all in-flight I/O has drained and whether its byte counters prove delivery. It does not change runtime behavior, quota settlement, Coordinator release, or production configuration.

Reviewed:
- `src/providers/worker-native/prepared-websocket-tcp-bridge.ts`
- `src/providers/worker-native/websocket-tcp-bridge.ts`
- `test/prepared-websocket-tcp-bridge.test.ts`
- `test/websocket-tcp-bridge.test.ts`

## Findings

### 1. Pump lifecycle is tracked, but the terminal barrier is incomplete

When `start()` succeeds, the prepared bridge stores exactly two pump promises in `pumps`: the WebSocket-to-TCP writer pump and the TCP-to-WebSocket reader pump.

Every call to `terminate()`:
1. changes bridge state to `stopped` synchronously;
2. stops the byte budget and fails the bounded queue;
3. starts `reader.cancel()` and `writer.abort()`, but intentionally does not await either returned promise;
4. closes the TCP socket and may initiate WebSocket close;
5. calls `Promise.allSettled(pumps).then(finish)`.

The state transition and event guards prevent new bridge work from being intentionally admitted after stop. Waiting for both pump promises is useful: a pump awaiting `writer.write()` or `webSocket.send()`'s synchronous call cannot be mistaken for an already-finished pump merely because `terminate()` was invoked.

However, `finish()` does not await the cancellation/abort promises themselves, does not inspect their outcomes, and does not have a separately recorded completion barrier for the underlying transport shutdown. The current tests do not establish that all relevant runtime I/O has reached a definitive terminal state for every cancellation, abort, and fault race.

Therefore `Promise.allSettled(pumps)` is a pump-settlement barrier, not a complete transport-drain proof.

### 2. TCP writes have an awaitable WritableStream operation, but not end-to-end delivery proof

The upload pump awaits `writer.write(accepted)`. This correctly keeps that pump pending while the WritableStream write operation remains pending, and a rejected write makes the relay uncertain.

A resolved WritableStream write can establish completion according to the underlying sink's contract. The bridge interface itself does not add a remote-peer acknowledgement or a stronger delivery guarantee. The bridge must not translate a resolved write into proof that the remote application consumed the bytes.

The existing test for a rejected TCP write correctly treats the reserved bytes as uncertain rather than refunding them.

### 3. WebSocket send has no awaitable delivery or drain acknowledgement

The download pump checks `readyState` and `bufferedAmount`, then calls `webSocket.send()`. The call is synchronous and the interface exposes no send-completion promise. The pump can therefore finish while bytes remain queued in the WebSocket implementation buffer.

The configured `bufferedAmount` ceiling bounds the observed amount before a send; it does not prove that previously queued bytes have drained or reached the peer. Neither `send()` returning nor a later close event alone proves delivery of earlier buffered payload.

### 4. Byte counters are reservation/acceptance accounting, not delivered-byte accounting

`relayChunk()` reserves bytes from `SharedRelayByteBudget` before invoking the transport forwarder. The snapshot reports those reserved bytes.

If `writer.write()` rejects or `webSocket.send()` throws, the reservation is retained and the terminal result is uncertain. This is the correct fail-closed treatment of an ambiguous outcome. But the counter cannot distinguish bytes delivered from bytes merely reserved or accepted by a local API.

Consequently, `bytesUp`, `bytesDown`, and `totalBytes` are safe quota reservation/accounting evidence for the current Grant, subject to reconciliation policy; they are not proof of end-to-end delivery.

### 5. Snapshot timing is stable only relative to the current bridge's own pump lifecycle

`finish()` is guarded by `finalizing`, removes listeners, releases stream locks, and takes one budget snapshot after the tracked pumps settle. The bridge state is already `stopped`, and the budget has been stopped, so later calls through the bridge's normal pump path cannot reserve additional bytes.

This gives a single terminal snapshot of the bridge's recorded reservations. It does not close the gap around unawaited cancellation/abort completion or WebSocket buffered data. It also does not independently prove that no runtime-level delivery can occur after the snapshot.

### 6. Existing tests cover important local races, not the missing delivery proof

The prepared bridge tests cover:
- local close not becoming peer-close evidence;
- clean and abnormal peer close classification;
- TCP EOF and WebSocket error fail-closed behavior;
- quota exhaustion across both pumps;
- send and TCP write exceptions retaining reservations as uncertain;
- late close events being ignored after stop.

The generic bridge tests include a blocked TCP write during queue overflow. These are valuable deterministic unit tests, but their fake WebSocket `send()` completes immediately and does not model a buffered network drain. The tests do not yet exercise a WebSocket send buffer that remains non-empty through terminal finalization, or cancellation/abort promises that remain pending independently of pump promises.

## Required invariants before any server-terminal settlement or slot release

Do not weaken the existing peer-close predicate or release the Coordinator based on the current terminal snapshot.

A future runtime-side terminal proof would need to be bound to the exact `connectionId`, `fencingToken`, `grantId`, `measurementEpoch`, and idempotent terminal operation ID, and establish at minimum:

1. no further payload can be admitted by bridge callbacks;
2. both pumps have settled;
3. all in-flight TCP write operations have definitive outcomes;
4. reader cancellation and writer abort/close operations have definitive outcomes;
5. WebSocket outbound buffering is drained or explicitly classified as undelivered/uncertain using a trustworthy runtime signal;
6. the TCP and WebSocket legs are terminal under a documented runtime contract;
7. the immutable byte snapshot distinguishes reserved, locally accepted, and demonstrably delivered bytes;
8. the evidence can be read back and replayed idempotently without changing its meaning.

The WebSocket API does not expose a per-message delivery acknowledgement. If the required guarantee cannot be obtained from documented Worker runtime semantics and a deterministic runtime test, the safe result remains uncertain and requires reconciliation rather than automatic Grant settlement or Coordinator release.

## Recommended next step

Keep current fail-closed behavior. Add focused tests for pending `reader.cancel()`/`writer.abort()` and persistent WebSocket `bufferedAmount` during finalization, but do not claim those tests alone prove edge-network delivery. Separately document which terminal actions can safely settle the Grant and which can release the Coordinator slot. Any change to settlement/release predicates requires a new explicit design review and adversarial tests.

## Explicit non-goals

- No runtime implementation change.
- No Grant renewal or Grant sizing policy.
- No change to peer-close acceptance criteria.
- No quota settlement or Coordinator release changes.
- No production bindings, secrets, routes, resources, webhooks, schedules, or deployment.
