# Stage D1 Endpoint Evidence Interfaces and Mock Contract Test Plan

**Status:** implementation plan; documentation only  
**Parent:** PR44 trusted Deployment/Endpoint evidence contract  
**Scope:** TypeScript ports, normalized data contracts, evaluator boundary, and deterministic mocked contract tests  
**Non-goals:** live Cloudflare API access, real network probes, secrets/tokens, D1 schema, migrations, bindings, Worker deployment, credential issuance, Job Runner integration, Relay, or production routing.

## 1. Purpose and implementation boundary

PR44 established that an Endpoint may be considered verified only when independent Control Plane and Data Plane evidence agree on the same immutable internal revision.

This plan translates that decision into testable TypeScript boundaries. The first implementation slice must remain pure and offline:

- Define normalized interfaces that do not leak Cloudflare's raw response shape into domain logic.
- Define a probe port that can be replaced by deterministic fakes.
- Evaluate evidence using an injected clock and explicit freshness policy.
- Test failure, ambiguity, identity mismatch, and propagation cases without network access.
- Keep secret retrieval and HTTP transport behind infrastructure adapters; do not put credentials in domain inputs or evidence records.

No live adapter is authorized by this plan. A later implementation proposal must separately review the concrete Cloudflare response mapping, token permission, secret source, probe transport, and operational limits.

## 2. Proposed TypeScript contracts

The following are design-level shapes. They are not yet production exports and do not imply that the current repository has these types.

### 2.1 Shared primitives

```ts
type UnixMillis = number;
type WorkerId = string;
type CloudflareAccountId = string;
type CloudflareScriptName = string;
type DeploymentId = string;
type VersionId = string;
type RevisionId = string;
type ProbeId = string;

type TrafficAllocation = {
  versionId: VersionId;
  percentage: number;
};

type ExpectedEndpoint = {
  scheme: "wss";
  hostname: string;
  port: number;
  path: string;
  tlsServerName: string;
  hostHeader: string;
};

type ExpectedWorkerIdentity = {
  workerId: WorkerId;
  accountId: CloudflareAccountId;
  scriptName: CloudflareScriptName;
  expectedArtifactDigest?: string;
  endpoint: ExpectedEndpoint;
};
```

All identifiers must be validated at adapter boundaries. The endpoint fingerprint must be derived from canonical endpoint fields and must not contain credentials, query secrets, or customer data.

### 2.2 Control Plane port

Domain code consumes normalized values only:

```ts
type DeploymentSnapshot = {
  deploymentId: DeploymentId;
  createdAt?: string;
  versions: TrafficAllocation[];
};

type VersionSnapshot = {
  versionId: VersionId;
  createdAt?: string;
  metadataArtifactDigest?: string;
};

type ControlPlaneSnapshot = {
  accountId: CloudflareAccountId;
  scriptName: CloudflareScriptName;
  observedAt: UnixMillis;
  activeDeployment: DeploymentSnapshot;
  versions?: VersionSnapshot[];
};

interface WorkerDeploymentReader {
  readActiveDeployment(
    identity: Pick<ExpectedWorkerIdentity, "accountId" | "scriptName">
  ): Promise<ControlPlaneSnapshot>;
}
```

Adapter requirements:

- The adapter must use the exact expected Account ID and Script Name supplied by trusted internal state.
- It must identify the active Deployment from the authoritative deployment listing, not infer activity from the newest uploaded Version.
- It must preserve every Version allocation and percentage returned for that Deployment.
- Missing, malformed, contradictory, or unsupported response data must become a typed failure; it must never be silently defaulted to a single Version at 100%.
- Raw API payloads and authorization headers must not enter domain results, evidence, exceptions, or logs.

The concrete adapter must separately validate Cloudflare's current API response schema and pagination behavior before implementation.

### 2.3 Data Plane Probe port

```ts
type ProbeChallenge = {
  value: string;
  expiresAt: UnixMillis;
};

type ProbeRequest = {
  probeId: ProbeId;
  expected: ExpectedWorkerIdentity;
  challenge: ProbeChallenge;
  deadlineAt: UnixMillis;
};

type ProbeObservation = {
  probeId: ProbeId;
  observedAt: UnixMillis;
  destinationFingerprint: string;
  tls: "passed" | "failed";
  websocketUpgrade: "passed" | "failed";
  challenge: "matched" | "mismatched" | "expired" | "missing";
  reportedWorkerId?: WorkerId;
  reportedRuntimeRevision?: VersionId;
};

interface EndpointProbe {
  execute(request: ProbeRequest): Promise<ProbeObservation>;
}
```

Probe requirements:

- Challenge generation is injected; production randomness must be cryptographically secure and short-lived.
- The probe must connect to the exact expected scheme, hostname, port, path, TLS server name, and Host value.
- A successful TLS handshake alone is not a successful probe.
- A successful WebSocket Upgrade alone is not a successful probe.
- Challenge matching and reported Worker identity/revision are mandatory.
- Probe observations must not contain client UUIDs, VLESS configuration, Cloudflare tokens, or account secrets.
- The production probe implementation is not part of this offline contract-test slice.

### 2.4 Evidence evaluation result

```ts
type EndpointEvidenceStatus =
  | "resource_ready"
  | "deployment_observed"
  | "endpoint_probe_passed"
  | "endpoint_verified"
  | "endpoint_unknown"
  | "endpoint_unhealthy";

type EvidenceFailureCode =
  | "CONTROL_PLANE_UNAVAILABLE"
  | "CONTROL_PLANE_MALFORMED"
  | "IDENTITY_MISMATCH"
  | "DEPLOYMENT_NOT_SINGLE_VERSION"
  | "ARTIFACT_MISMATCH"
  | "PROBE_UNAVAILABLE"
  | "PROBE_TARGET_MISMATCH"
  | "TLS_FAILED"
  | "WEBSOCKET_UPGRADE_FAILED"
  | "CHALLENGE_INVALID"
  | "RUNTIME_IDENTITY_MISMATCH"
  | "REVISION_MISMATCH"
  | "EVIDENCE_STALE";

type EndpointEvidenceDecision = {
  status: EndpointEvidenceStatus;
  revisionId?: RevisionId;
  deploymentId?: DeploymentId;
  activeVersions: TrafficAllocation[];
  controlPlaneObservedAt?: UnixMillis;
  probeObservedAt?: UnixMillis;
  expiresAt?: UnixMillis;
  failureCode?: EvidenceFailureCode;
};

type EvidenceFreshnessPolicy = {
  maxControlPlaneAgeMs: number;
  maxProbeAgeMs: number;
  maxObservationSkewMs: number;
};

interface EndpointEvidenceEvaluator {
  evaluate(input: {
    expected: ExpectedWorkerIdentity;
    controlPlane: ControlPlaneSnapshot;
    probe: ProbeObservation;
    now: UnixMillis;
    freshness: EvidenceFreshnessPolicy;
  }): EndpointEvidenceDecision;
}
```

Evaluator requirements:

- Be deterministic and side-effect free.
- Require exactly one active Version at exactly 100 percent for this MVP.
- Reject negative, non-finite, missing, or out-of-range percentages.
- Require Control Plane Account/Script identity to equal the expected identity.
- Require Probe destination fingerprint and reported Worker ID to match the expected identity.
- Require the reported runtime revision to equal the sole active Version ID.
- Enforce each freshness limit and the maximum observation skew.
- Never create a verified decision from missing or ambiguous evidence.
- Generate an immutable revision identifier only after all required identity and evidence checks pass. The implementation must document the canonical revision input before choosing a hashing strategy.

TTL values are configuration, not hard-coded assumptions in the evaluator. Operational values remain undecided until measured.

## 3. Typed adapter failures

Infrastructure adapters should normalize expected failures into a discriminated error union. At minimum distinguish:

- authorization/permission failure;
- not found or wrong Account/Script;
- rate limiting;
- timeout/network failure;
- malformed or incomplete response;
- unsupported response shape.

The domain evaluator should not parse provider-specific HTTP status bodies. Error messages must be sanitized and must not include request headers, tokens, raw challenge values, or full provider payloads.

A timeout or unavailable dependency produces an unknown/unverified outcome, never a successful default.

## 4. Mock contract test matrix

Tests must use in-memory fixtures and injected clocks. No test may call Cloudflare, public DNS, a real WebSocket endpoint, or a production secret store.

### Control Plane adapter contract

1. Uses the expected Account ID and Script Name exactly.
2. Selects the active Deployment, not merely the newest uploaded Version.
3. Preserves all Version IDs and traffic percentages.
4. Rejects empty deployment lists and missing active Deployment.
5. Rejects malformed or missing Version allocation data.
6. Does not convert multiple Versions into a synthetic 100-percent Version.
7. Handles provider timeout, rate limit, authorization failure, and malformed payload distinctly.
8. Does not expose authorization material or raw provider payloads in returned errors.

### Probe adapter contract

9. Uses the exact expected endpoint tuple (scheme, hostname, port, path, TLS SNI, Host).
10. Treats TLS failure as failure even if a mock reports an HTTP response.
11. Treats WebSocket Upgrade failure as failure even if TLS passed.
12. Rejects missing, mismatched, and expired challenges.
13. Rejects missing or mismatched Worker identity.
14. Rejects missing or mismatched runtime revision.
15. Does not return challenge secrets or credential/configuration material in observations or errors.

### Pure evaluator contract

16. Verifies only a single active Version at exactly 100 percent.
17. Rejects two active Versions, partial traffic, zero traffic, invalid percentages, and incomplete allocation.
18. Rejects Account ID, Script Name, Worker ID, endpoint fingerprint, and runtime revision mismatches.
19. Rejects artifact digest mismatch when an expected digest is configured and evidence is available.
20. Returns unknown for unavailable, malformed, stale, or temporally inconsistent evidence.
21. Enforces independent Control Plane age, Probe age, and observation-skew limits using the injected clock.
22. Produces the same decision for identical inputs and does not mutate input objects.
23. Does not mark a previous revision valid after Deployment, Version, or endpoint identity changes.
24. Never includes secrets or raw provider payloads in the decision.

### Boundary and regression contract

25. No test uses live network access or real account credentials.
26. No D1 schema, migration, binding, Durable Object namespace, Worker resource, route, or deployment is created or modified.
27. No Credential, Intent, Subscription, Assignment, or Job Runner state is written.
28. Existing credential issuance and quota behavior remains untouched.

## 5. Suggested implementation sequence after this plan

1. Add pure TypeScript contract types and runtime validators.
2. Add fixture builders and contract tests for normalized Cloudflare deployment snapshots.
3. Add Probe fixtures and contract tests.
4. Add the pure evaluator and deterministic freshness tests.
5. Add a mocked adapter contract suite that verifies provider mapping without network access.
6. Review the complete diff and exact-head CI before proposing any real adapter.

Steps 1–5 should be a separate implementation PR after this plan is reviewed. They must not be combined with Job Runner integration.

## 6. Explicit exclusions and approval gates

This plan does not authorize:

- creating or storing a Cloudflare API Token or changing account permissions;
- making any live Cloudflare API request;
- deploying, uploading, or changing a Worker or Version;
- enabling workers.dev, routes, domains, or public endpoints;
- executing a real TLS/WebSocket Probe;
- creating D1 tables, migrations, bindings, or Durable Objects;
- connecting evidence evaluation to credential issuance, Intent persistence, or the commerce Job Runner;
- activating Relay, VLESS public routing, Telegram webhook, cron, or production behavior.

Any of these requires a separate proposal and explicit approval. PR44 and this planning PR remain Draft/open/unmerged.
