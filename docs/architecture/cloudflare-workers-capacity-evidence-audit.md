# Cloudflare Workers Capacity Evidence Audit

**Status:** documentation/evidence audit only  
**Parent:** PR54 normal commerce Assignment allocation audit  
**Base:** PR54 head `66b2c2dafa5f4709bb3f02a005480eef06728972`  
**Scope:** compare Cloudflare Workers' documented platform limits and observability with VIRAN's proposed reservable capacity resources.  
**Non-goals:** account inspection, live API calls, load tests, deployment, D1/DO changes, routes, or production activation.

## 1. Executive conclusion

The current Cloudflare Workers platform documentation does **not** establish a fixed per-Worker concurrency or throughput quota that VIRAN can reserve as a provider-guaranteed capacity slot.

Cloudflare documents account-plan ceilings, per-invocation limits, per-isolate memory limits, and observability metrics. Workers also scale automatically across Cloudflare's global network, with no general requests-per-second limit. These facts are useful for platform eligibility, alerting, and account-wide guardrails; they do not establish an independently allocatable per-Worker VLESS session capacity.

Accordingly:

- `concurrent_session_slots` remains a candidate only. It can become an **internally enforced, empirically calibrated VIRAN admission limit** if the entire traffic path is attributed to the Coordinator and repeatable stress/failure tests establish a safe operating ceiling. It must not be described as a Cloudflare-guaranteed capacity limit.
- `assignment_commitment_slots` is an internal policy/commitment counter, not a provider resource. It may prevent VIRAN from over-promising its own policy budget, but it does not prove runtime capacity.
- CPU time, memory, subrequest limits, request counts, and Analytics metrics are not interchangeable with concurrent client sessions and must not be converted into session slots by guesswork.
- No Cloudflare-native resource is approved as a production-reservable Pool by this audit.

**Allocation remains fail-closed** until a concrete resource definition has an authoritative source, exact unit, Assignment attribution, safe admission ceiling, atomic reservation lifecycle, and reproducible load/reconciliation evidence.

## 2. Official Workers platform limits

The current Workers Limits documentation (last updated 2026-12-22) lists the following Free-plan limits:

| Documented limit | Scope/meaning | Capacity conclusion |
|---|---|---|
| 100,000 requests/day | Workers Free account daily request ceiling | Account-wide usage guardrail; not a per-Worker session limit |
| 10 ms CPU/request | CPU execution time per HTTP invocation | Per-invocation ceiling, not reserved CPU capacity |
| 128 MB memory | Per V8 isolate | Not a fixed Worker-wide memory pool; one isolate can serve many concurrent requests |
| 50 subrequests/request | Per invocation | Not client-session capacity |
| 6 simultaneous outgoing connections/request | Outbound connections waiting for response headers during initial establishment | Not a cap on inbound client connections or concurrent VLESS sessions |
| 100 Workers | Account-plan Worker count ceiling | Resource inventory ceiling, not runtime capacity |

The documentation explicitly says Workers scale automatically across Cloudflare's global network and there is no general requests-per-second limit. It also says a single isolate can handle many concurrent requests. Therefore a numeric `concurrent_session_slots` value cannot be read from these platform limits.

Sources:
- Cloudflare Workers Limits: https://developers.cloudflare.com/workers/platform/limits/
- Relevant documented sections: account plan limits, CPU time, memory, daily requests, simultaneous open connections.

## 3. Why the six-connection limit is not a session limit

The documented value of six is the number of simultaneous **outgoing connections per invocation** waiting for response headers during connection establishment. It applies to outbound `fetch()`, certain storage/cache/queue calls, TCP socket opens, and outbound WebSockets.

It is not:
- six inbound clients per Worker;
- six active WebSocket clients per isolate;
- six VLESS sessions per Worker;
- a per-Assignment reservation unit.

Once response headers arrive, an outbound connection no longer counts toward this limit. A seventh connection is queued while the six initial handshakes remain pending. Using this number as a concurrent-session capacity would be a category error.

## 4. CPU and memory are guardrails, not reservation units

The Free CPU ceiling is measured per invocation. CPU waiting on network/database I/O does not count toward CPU time. The 128 MB memory ceiling is per isolate; the documentation says an isolate can handle many concurrent requests and shares its memory among them.

These limits do not expose:
- a guaranteed CPU share reserved for one Worker;
- a stable number of VLESS sessions per Worker;
- an allocatable memory quota per Assignment;
- an atomic provider reservation/release API for such a quota.

VIRAN may collect CPU/memory telemetry where supported and use it to identify overload or unhealthy Workers. It must not translate those measurements into reservable units without a separately validated model and an enforceable admission rule.

## 5. Analytics: useful telemetry, not live capacity authority

Cloudflare's Workers Metrics documentation describes per-Worker aggregate request data, including invocations, errors, request duration P99, CPU time P99, wall time P99, startup time P99, memory usage, and location breakdowns.

Important limitations for VIRAN:
- These are aggregate observability metrics over a selected time range, not a direct count of currently admitted VLESS sessions.
- Request-duration P99 is not the same as active-connection count or remaining session headroom.
- Memory usage is shown as isolate memory at the end of invocations, not a per-Assignment reservation ledger.
- The documentation notes traffic metrics can lag near the latest minutes for shorter time ranges.
- Worker-level aggregate metrics do not by themselves attribute resource consumption to a specific VIRAN Assignment or Subscription.

Analytics and Logs can inform health/quality ranking and incident detection. They do not replace the Connection Coordinator's authoritative session lifecycle or the capacity reservation ledger.

Source:
- Cloudflare Workers Metrics and Analytics: https://developers.cloudflare.com/workers/observability/metrics-and-analytics/

## 6. Candidate disposition

### 6.1 `concurrent_session_slots`

**Disposition: candidate for a VIRAN-internal admission ceiling; not yet approved as reservable.**

Potential path to evidence:
1. Ensure every VLESS admission passes through the per-Worker Connection Coordinator before any payload is forwarded.
2. Count pending, active, closing, and uncertain sessions conservatively; free a slot only on the already-approved safe terminal transitions.
3. Prove each session is attributed to exactly one Assignment/Subscription and deduplicated across retries, epochs, and late events.
4. Establish representative workload profiles and repeatable load tests on the actual deployed Worker path, including long-lived WebSockets, reconnect storms, runtime restarts, CPU/memory pressure, and network failures.
5. Establish a conservative configured cap below the observed failure knee, with explicit safety margin and versioned calibration evidence.
6. Verify atomic reservation/activation/release under concurrent admissions and stale/unknown outcomes.
7. Monitor actual disconnect/error/latency rates and fail closed when evidence is stale or health degrades.

Even after these tests, the value means "VIRAN's tested admission policy for this deployment profile", not "Cloudflare guarantees this many sessions".

No benchmark value, slot count, or threshold is approved by this audit.

### 6.2 `assignment_commitment_slots`

**Disposition: internal policy counter only.**

This counter could express how many Assignments VIRAN is willing to commit to an account/Worker under its own commercial policy. It does not measure Cloudflare capacity or prove that a Worker can carry the promised workload. It cannot be the sole safety basis for allocation and must be labeled as a policy budget if retained.

### 6.3 Account daily request budget

**Disposition: account-wide guardrail/telemetry; not per-Worker capacity.**

The Free-plan daily request ceiling is account-wide. It may be monitored as a shared account budget if an authoritative and sufficiently fresh usage source is available. It cannot be split into per-Worker pools by simply dividing the daily count, and a VLESS session is not equivalent to a fixed number of requests over a day. Do not infer request consumption from subscription GB or duration.

## 7. Required proof before any resource becomes reservable

A future resource proposal must include all of the following:

1. Canonical resource definition and unit.
2. Exact scope: account, Worker, or Assignment.
3. Authoritative source and freshness/uncertainty behavior.
4. A mapping from source observations to the resource's actual occupied/free counter.
5. Assignment-level attribution and event identity/epoch/sequence.
6. An enforceable admission/reservation operation that runs before payload forwarding.
7. Atomic idempotent reserve, commit, and release with safe behavior for unknown results.
8. Concurrent load tests showing no over-admission beyond the configured internal ceiling.
9. Failure/restart/reconnect and late-report reconciliation tests.
10. A versioned calibration method, representative workload, safety margin, and explicit statement of what the limit does—and does not—guarantee.

If any requirement is missing, the resource remains telemetry/candidate and cannot back a production Capacity Pool.

## 8. Impact on the next implementation steps

The correct next engineering work is **not** to create a guessed capacity Pool or add a numeric demand profile. It is to preserve the fail-closed path and gather evidence in isolated tests:

1. Complete the end-to-end Connection Coordinator + VLESS Relay path in an offline/test environment before any public route is wired.
2. Build deterministic synthetic session workloads and verify Coordinator attribution and lifecycle behavior.
3. Define a benchmark protocol and record measured outcomes without promoting a capacity value yet.
4. Only after repeatable evidence exists, propose a versioned internal admission cap and a reservable-resource contract for review.
5. Separately monitor Cloudflare account-level Free-plan limits; do not model them as per-Worker slots.

This audit does not authorize live Worker deployment or production benchmarking. Any future test that consumes Cloudflare account resources or changes a deployed Worker requires separate explicit approval.

## 9. Safety boundary

Documentation only. No Cloudflare account was inspected; no credentials or tokens were used; no live API, Analytics API, load test, endpoint probe, D1/DO mutation, Worker upload/version/deployment, route/domain change, Relay, Telegram webhook, cron, or production activation was performed.

All PRs remain Draft/open/unmerged unless the project owner explicitly approves a merge.
