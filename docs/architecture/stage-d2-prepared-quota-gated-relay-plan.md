# Stage D2 Plan: Prepared, Quota-Gated WebSocket/TCP Relay

**Status:** implementation plan and contract audit only  
**Parent:** PR55 Cloudflare Workers capacity evidence audit  
**Base commit:** `e804bb3bebf600eacdd01bff90a1506212911875`  
**Scope:** define an offline, testable two-phase Relay bridge contract before implementing or wiring it.  
**Non-goals:** public VLESS route, production bindings, Cloudflare account/API operations, Worker upload/deployment, live endpoint probes, migrations, secrets, Telegram webhook changes, or capacity calibration.

## 1. Executive decision

The current `createWebSocketTcpBridge()` is an immediately-starting transport primitive. It attaches WebSocket listeners and starts both pumps during construction. It has bounded buffering and backpressure, but it does not know about VLESS admission, Byte Grants, or the Coordinator lifecycle.

It must not be called by a customer-facing route in its current form.

D2 should introduce a **prepared bridge** with an explicit, one-way start transition:

1. `prepare` attaches bounded listeners and acquires the required stream locks, but forwards no payload in either direction.
2. While prepared, inbound WebSocket messages may be retained only within strict byte/chunk limits. TCP readable data must not be consumed and forwarded before start; if the chosen stream implementation requires reading to establish readiness, read data must remain in a bounded queue and be covered by the same accounting rules.
3. `start` is idempotent for the same bridge instance and opens both forwarding gates exactly once.
4. Every byte crossing either direction is charged against one shared Byte Grant budget before the corresponding write/send is attempted.
5. The combined upload + download amount must never exceed the grant.
6. Any unknown write/send outcome or terminal transport failure stops forwarding and is surfaced for conservative Coordinator/Quota reconciliation. The bridge never declares a Coordinator connection closed and never releases a slot itself.

This PR is a plan only. The exact API and implementation must be confirmed by tests before any route integration.

## 2. Current code boundary

The current implementation is in `src/providers/worker-native/websocket-tcp-bridge.ts`:

- `createWebSocketTcpBridge(webSocket, tcpSocket, options)` immediately attaches `message`, `close`, and `error` listeners.
- It starts a WebSocket-to-TCP queue pump and a TCP-to-WebSocket read pump before returning.
- It limits message size, queued bytes/chunks, and WebSocket `bufferedAmount`.
- It terminates both transports on overflow or terminal errors.
- Its `done` promise reports when both pumps stop.

The primitive intentionally has no authentication, VLESS parsing, destination resolution, quota, Byte Grant, Coordinator state, or lifecycle authority. Its existing tests establish transport behavior only; they do not prove a pre-admission payload barrier or quota enforcement.

Related components are separate:
- `connection-admission-saga.ts` coordinates Coordinator reserve → Quota Ledger admission → Coordinator activation. It explicitly does not start Relay.
- `connection-coordinator-do.ts` owns the durable per-Worker connection lifecycle.
- `quota-ledger-do.ts` owns authoritative Byte Grant/session state.
- `tcp-socket-opener.ts` applies destination policy and opens a validated TCP socket.

D2 must preserve these boundaries rather than moving business authority into the bridge.

## 3. Proposed bridge contract

The implementation should expose a prepared lifecycle, with names finalized after API review. A possible shape is:

```ts
interface PreparedWebSocketTcpBridge {
  readonly state: "prepared" | "running" | "stopped";
  readonly done: Promise<RelayTerminalResult>;
  start(grant: RelayByteGrant): RelayStartResult;
  close(reason?: RelayCloseReason): void;
}
```

The above is illustrative, not an approved public API. The final contract must define:
- whether `prepare` is synchronous or asynchronous;
- which listeners/locks it installs;
- whether pre-start WebSocket data is queued or the handshake layer owns the bounded initial buffer;
- how the first VLESS payload bytes are transferred exactly once;
- how duplicate `start` calls behave;
- how start with a different grant or identity is rejected;
- how close-before-start differs from terminal close-after-start;
- how a terminal result distinguishes clean close, quota exhaustion, backpressure, transport error, and uncertain outcome.

The grant supplied to `start` must be a validated immutable snapshot from the authoritative Quota Ledger readback, not a caller-invented byte count. It must bind at least:
- grant ID and sequence;
- session ID;
- Assignment ID and Worker ID;
- source instance ID and measurement epoch;
- granted byte count and expiry;
- the exact Connection ID / admission identity needed by the orchestrator.

D2 must not independently mint or renew grants.

## 4. Two-phase behavior and safety invariants

### 4.1 Prepared phase

- No `writer.write` to TCP and no `webSocket.send` may occur.
- No TCP payload may be forwarded, including bytes buffered after the VLESS header.
- WebSocket messages arriving early must either remain with the upstream handshake/parser in a bounded pre-admission buffer or enter a bounded bridge queue. They must not be silently dropped or duplicated.
- Queue byte and chunk limits apply before the first byte is retained.
- Overflow fails closed and reports a terminal pre-start failure; it must not claim Relay handoff occurred.
- A prepared socket may be open, but no payload write is allowed.
- Close-before-start must be distinguishable from a Relay that started and later closed, so the Coordinator's pre-Relay abort evidence cannot be misused.

### 4.2 Start transition

- Start is permitted only after the orchestrator has proven Coordinator state `active` and an exact matching active Session + open Byte Grant by authoritative readback.
- The bridge validates the grant identity against the prepared connection identity before opening either direction.
- The start transition is one-way. A stopped bridge cannot restart.
- Concurrent or repeated start calls cannot create multiple pumps or reset the byte counter.
- If the result of the activation/readback is unknown, the orchestrator must not call start.
- D2 itself does not perform Coordinator or Ledger calls; it accepts a verified grant snapshot from trusted orchestration.

### 4.3 Shared bidirectional quota gate

One grant is a **single combined byte budget**, not separate upload and download budgets.

- A single shared counter governs WebSocket → TCP and TCP → WebSocket.
- Each chunk must reserve its exact forwarded byte count synchronously before the write/send attempt, so interleaved pumps cannot each spend the same remaining bytes.
- If a chunk is larger than the remaining budget, only the permitted prefix may be forwarded; no byte beyond the grant may cross. The bridge then stops with a quota-exhausted terminal result. If safe partial-chunk forwarding cannot be implemented for a transport, reject the whole chunk and stop without forwarding it.
- A byte count must not be refunded after an ambiguous write/send outcome. Mark the terminal result uncertain and leave settlement to the Quota Ledger protocol.
- The accounting contract must state whether a byte is considered forwarded at successful `writer.write` resolution or at invocation, and how the synchronous WebSocket `send()` API is represented. The conservative design must never permit over-forwarding even if it temporarily over-reserves.
- The bridge reports directional counts separately (`bytesUp`, `bytesDown`) and their sum must equal the total charged amount.
- No next grant is automatically requested by D2. Grant renewal and multi-grant session accounting are separate orchestration work.

### 4.4 Terminal and uncertain outcomes

- A clean WebSocket close, TCP EOF, explicit local close, quota exhaustion, backpressure overflow, and transport error must have distinct terminal reasons.
- `done` must settle once; listeners and stream locks must be cleaned up idempotently.
- The bridge may close local transports, but it must not call `confirmClose`, `abortPending`, or mark a Coordinator record terminal.
- If transport closure is not proven, orchestration must preserve an uncertain connection and occupied slot.
- No error message or event may log UUIDs, customer config, account IDs, tokens, or payload bytes.

## 5. Required offline test matrix

Tests must use deterministic fake WebSocket/TCP transports and must not require a live Worker, Cloudflare account, external host, or deployed endpoint.

### Prepared barrier
- Construct/prepare the bridge and emit WebSocket messages; assert zero TCP writes and zero WebSocket sends.
- Provide TCP readable data before start; assert no WebSocket send before start.
- Include initial bytes after the VLESS header and prove they are delivered exactly once after start.
- Overflow pre-start byte and chunk bounds; assert fail-closed behavior and no forwarding.
- Close or error before start; assert no Relay-start evidence is produced.

### Start and identity
- Start with a matching grant; assert exactly one set of pumps starts.
- Duplicate start with the same grant is idempotent and does not reset counters.
- Start with a different grant, session, Assignment, Worker, epoch, or connection identity is rejected.
- Start after stop is rejected.
- Simulate Coordinator activation unknown at orchestration layer; assert start is never called.

### Combined quota boundary
- Test grant minus one, exact grant, and grant plus one byte.
- Test oversized chunks in each direction and concurrent/interleaved upload + download.
- Prove upload and download consume the same counter.
- Prove no chunk can race past the last remaining byte.
- Prove bytes beyond the grant never reach either transport.
- Test a send/write failure after budget reservation; do not refund an ambiguous amount.
- Verify directional counts and total count invariants.

### Backpressure and cleanup
- WebSocket bufferedAmount ceiling and bounded queue byte/chunk limits.
- TCP writer backpressure and slow consumer.
- Simultaneous close/error on both sides.
- TCP read/write rejection, WebSocket send exception, cancellation, and repeated close.
- `done` settles once; listeners/locks are released; no unhandled promise rejection.
- Unknown terminal outcome remains uncertain and is not translated into Coordinator close evidence.

### Integration boundary
- Test the bridge with a fake, already-verified grant snapshot only.
- Keep Coordinator and Quota Ledger behavior tested in their own suites.
- D3 must later add an orchestration integration test proving the event order: prepared → Coordinator active + exact Ledger readback → bridge start → first payload forward.
- D2 tests must not imply the complete VLESS path is ready.

## 6. Implementation sequencing

1. Audit existing bridge tests and stream semantics; identify any assumptions about immediate pump startup.
2. Define immutable grant/connection identity types and typed terminal outcomes without adding D1/Coordinator/Ledger calls to the bridge.
3. Implement prepare/start with a closed forwarding gate and bounded pre-start buffering.
4. Implement one shared byte-budget primitive used by both directions.
5. Add deterministic fake-transport tests for every matrix above, including interleavings and ambiguous failures.
6. Run the full required CI suite on the exact final commit SHA.
7. Only after D2 is reviewed should D3 compose authentication, admission, destination/socket preparation, and the prepared bridge in an internal-only Worker runtime test. No public route is part of D2 or D3 by default.

## 7. Explicit non-goals and release gates

- No public VLESS/WebSocket route or customer traffic.
- No live Cloudflare API calls, account inspection, deployment, endpoint probe, or load test.
- No production Durable Object bindings, namespace changes, D1 migrations, secrets, cron, webhook, or DNS/domain changes.
- No guessed session-capacity number, capacity Pool, resource-demand profile, or Cloudflare guarantee.
- No automatic release of Coordinator slots on uncertain transport outcomes.
- No claim of production readiness from bridge-only tests.
- All PRs remain Draft/open/unmerged unless the project owner explicitly approves merge.
