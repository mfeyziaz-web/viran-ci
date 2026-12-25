# Stage D2-A Relay close evidence contract

## Status

Implemented as an offline transport contract. This change does not connect the bridge to the Connection Coordinator or Quota Ledger, does not add a public route, and does not activate production traffic.

## Evidence model

A Relay terminal result may include a `closeEvidence` record only when the bridge observes a WebSocket `close` event while it is still running or prepared.

The record is bound to the bridge's connection context and contains:

- connection ID and Coordinator fencing token captured by the prepared bridge;
- normalized classification: `clean_peer_close` or `abnormal_peer_close`;
- observed WebSocket close code;
- the browser/runtime `wasClean` flag;
- peer-provided close reason;
- local observation timestamp in milliseconds.

The accepted clean-peer condition is deliberately strict: `wasClean === true` and close code `1000`. All other close-event combinations are abnormal/uncertain. A later orchestration layer must additionally bind the observation to the exact Coordinator connection ID and fencing token before it can confirm Coordinator closure.

## Non-evidence cases

The following do not create peer-close evidence:

- locally initiated bridge close;
- a close event arriving after a prior terminal error/close;
- TCP EOF;
- quota exhaustion;
- timeout, backpressure, or generic transport failure.

TCP EOF is marked uncertain because it is not proof that the WebSocket peer completed a clean close. Abnormal WebSocket close is also uncertain. Neither condition permits capacity release.

A clean peer close before Relay start is recorded as a pre-start close only; it is not proof that a Relay handoff occurred.

## Terminal semantics

- Clean normal peer close after start: `websocket_clean_peer_close`, non-uncertain, with explicit close evidence.
- Abnormal/unclean peer close: `websocket_abnormal_close`, uncertain, with abnormal close evidence.
- Local close: `local_close`, no peer close evidence.
- TCP EOF: `tcp_eof`, uncertain, no peer close evidence.
- WebSocket error: `websocket_error`, uncertain, no peer close evidence; any later close event is ignored.

The bridge never confirms Coordinator closure or releases capacity. A future orchestrator must require explicit clean peer-close evidence and authoritative identity/fencing readback before invoking the Coordinator close-confirmation operation.

## Offline tests

Tests cover clean peer close, abnormal close, local close, TCP EOF, WebSocket error followed by a late close event, and the existing pre-start/terminal/quota boundaries.
