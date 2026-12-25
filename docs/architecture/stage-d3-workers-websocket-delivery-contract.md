# Stage D3: Workers WebSocket delivery and close contract

## Scope

This document records the documented Cloudflare Workers WebSocket API contract relevant to Relay terminal evidence, and compares it with the current VIRAN bridge implementation and test findings.

Reviewed at the PR80 head:
- `wrangler.jsonc`
- `src/providers/worker-native/prepared-websocket-tcp-bridge.ts`
- `docs/architecture/stage-d3-worker-websocket-close-runtime-findings.md`
- `docs/architecture/stage-d3-relay-io-drain-evidence-audit.md`
- `test/relay-io-drain-evidence.test.ts`

Cloudflare documentation consulted:
- Workers WebSockets runtime API: https://developers.cloudflare.com/workers/runtime-apis/websockets/
- Workers WebSockets examples: https://developers.cloudflare.com/workers/examples/websockets/

## Project compatibility configuration

The checked-in `wrangler.jsonc` sets `compatibility_date` to `2026-12-05`. It enables `nodejs_compat` and does not explicitly disable the WebSocket automatic close-reply compatibility behavior.

Cloudflare documents `web_socket_auto_reply_to_close` as enabled by default for compatibility dates on or after `2026-04-07`. Therefore the current configured date is within the default-enabled period, unless a future configuration explicitly overrides that behavior.

The existing local Worker runtime tests are useful deterministic tests, but they are not live-edge network fault-injection tests.

## Documented API guarantees and limits

### 1. A successful send call is not delivery evidence

Cloudflare documents `WebSocket.send()` as queueing a message for the other endpoint. The same documentation warns that after a connection failure, `send()` may silently discard messages and that a non-throwing call does not guarantee delivery.

Consequences for VIRAN:
- A synchronous return from `send()` is not proof that the peer received the payload.
- A later close event is not, by itself, proof that every previously queued payload was delivered.
- The bridge's `bytesDown` counter is not a delivered-byte counter; it is updated through the shared Grant budget before the transport call completes.

Do not use successful `send()` return or the current byte snapshot as standalone proof for final usage settlement.

### 2. Queue observations are not peer acknowledgements

The bridge checks `bufferedAmount` before sending and applies a configured ceiling. That is a useful local memory/backpressure guard. It does not provide a per-message acknowledgement from the peer application.

The documented Workers API does not provide a per-send completion promise or peer-application delivery acknowledgement. Do not invent one from `readyState`, `bufferedAmount`, or event ordering.

### 3. Close events describe close state, not necessarily who initiated it

Cloudflare documents automatic reciprocal Close-frame handling for compatibility dates on or after `2026-04-07`. With this behavior, the runtime transitions the socket to `CLOSED` before firing the close event.

The existing local runtime test also observed close events at both endpoints for a Worker-initiated close, with normal close metadata. Thus `code`, `wasClean`, and `readyState` alone cannot establish which side initiated the close.

The bridge's current guard—setting its internal state to `stopped` before locally initiating `close()`, then ignoring the resulting close event—is important and must remain. Do not weaken the peer-close evidence predicate based only on the close event fields.

### 4. Stream cancellation and abort are independent asynchronous operations

PR80 tests establish that the current terminal promise can resolve while the underlying `reader.cancel()` and `writer.abort()` promises remain pending. The bridge waits for its tracked pump promises but does not await those cancellation/abort promises.

PR80 also establishes that a terminal result can be produced while a fake WebSocket implementation buffer remains non-empty. This is a deterministic model of the boundary, not a claim about a real peer's delivery state.

Waiting for cancellation/abort promises could strengthen local teardown evidence, but an unbounded wait could itself prevent terminal progress. No cancellation/abort deadline or timeout policy has been approved. Do not add a guessed timeout or claim a full drain barrier without an explicit bounded policy and adversarial tests.

## Evidence classification

| Observation | What it can support | What it cannot prove alone |
|---|---|---|
| Bridge state becomes stopped | No new bridge work should be admitted through guarded callbacks | Runtime/network delivery has ceased |
| Both pump promises settle | The tracked pump functions have settled | All cancellation/abort operations have settled |
| `reader.cancel()` / `writer.abort()` initiated | Teardown was requested | Teardown completed |
| `send()` returns without throwing | Local send call accepted/queued according to API behavior | Peer receipt or application consumption |
| `bufferedAmount` observation | A local queued-byte amount at that instant | End-to-end delivery or a durable drain acknowledgement |
| WebSocket close event | A close event and its reported close metadata were observed | Initiator identity or delivery of all earlier payload |
| Current Grant budget snapshot | Bytes reserved in the local Grant budget | Bytes demonstrably delivered end-to-end |

## Required safety decision

Keep Grant settlement and Connection Coordinator slot release as separate transitions with separate evidence requirements.

Until a trustworthy terminal evidence contract exists:
- retain the current fail-closed handling for ambiguous transport outcomes;
- do not settle an uncertain Grant from `send()` return, `bufferedAmount`, close metadata, or the current terminal snapshot alone;
- do not release an uncertain Coordinator slot from those observations alone;
- reconcile uncertain outcomes through an idempotent, identity-bound process;
- preserve the local-close guard and the existing strict peer-close predicate.

A future proof object, if feasible, must be bound to `connectionId`, `fencingToken`, `grantId`, `measurementEpoch`, and an idempotent terminal operation ID. It must state exactly which local operations completed and must not label locally queued/reserved bytes as delivered bytes.

## Explicit non-goals

- No runtime implementation or acceptance-predicate change.
- No Grant sizing, TTL, renewal, or reporting-window policy.
- No timeout/deadline values introduced.
- No automatic Grant settlement or Coordinator release.
- No migration, binding, secret, route, Cloudflare resource, webhook, schedule, or deployment change.
