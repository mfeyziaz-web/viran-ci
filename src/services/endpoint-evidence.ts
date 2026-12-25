export type UnixMillis = number;
export type WorkerId = string;
export type CloudflareAccountId = string;
export type CloudflareScriptName = string;
export type DeploymentId = string;
export type VersionId = string;
export type RevisionId = string;
export type ProbeId = string;

export type TrafficAllocation = {
  versionId: VersionId;
  percentage: number;
};

export type ExpectedEndpoint = {
  scheme: "wss";
  hostname: string;
  port: number;
  path: string;
  tlsServerName: string;
  hostHeader: string;
};

export type ExpectedWorkerIdentity = {
  workerId: WorkerId;
  accountId: CloudflareAccountId;
  scriptName: CloudflareScriptName;
  expectedArtifactDigest?: string;
  endpoint: ExpectedEndpoint;
};

export type DeploymentSnapshot = {
  deploymentId: DeploymentId;
  createdAt?: string;
  versions: TrafficAllocation[];
};

export type VersionSnapshot = {
  versionId: VersionId;
  createdAt?: string;
  metadataArtifactDigest?: string;
};

export type ControlPlaneSnapshot = {
  accountId: CloudflareAccountId;
  scriptName: CloudflareScriptName;
  observedAt: UnixMillis;
  activeDeployment: DeploymentSnapshot;
  versions?: VersionSnapshot[];
};

export interface WorkerDeploymentReader {
  readActiveDeployment(
    identity: Pick<ExpectedWorkerIdentity, "accountId" | "scriptName">
  ): Promise<ControlPlaneSnapshot>;
}

export type ProbeChallenge = {
  value: string;
  expiresAt: UnixMillis;
};

export type ProbeRequest = {
  probeId: ProbeId;
  expected: ExpectedWorkerIdentity;
  challenge: ProbeChallenge;
  deadlineAt: UnixMillis;
};

export type ProbeObservation = {
  probeId: ProbeId;
  observedAt: UnixMillis;
  destinationFingerprint: string;
  tls: "passed" | "failed";
  websocketUpgrade: "passed" | "failed";
  challenge: "matched" | "mismatched" | "expired" | "missing";
  reportedWorkerId?: WorkerId;
  reportedRuntimeRevision?: VersionId;
};

export interface EndpointProbe {
  execute(request: ProbeRequest): Promise<ProbeObservation>;
}

export type EndpointEvidenceStatus =
  | "resource_ready"
  | "deployment_observed"
  | "endpoint_probe_passed"
  | "endpoint_verified"
  | "endpoint_unknown"
  | "endpoint_unhealthy";

export type EvidenceFailureCode =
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

export type EndpointEvidenceDecision = {
  status: EndpointEvidenceStatus;
  revisionId?: RevisionId;
  deploymentId?: DeploymentId;
  activeVersions: TrafficAllocation[];
  controlPlaneObservedAt?: UnixMillis;
  probeObservedAt?: UnixMillis;
  expiresAt?: UnixMillis;
  failureCode?: EvidenceFailureCode;
};

export type EvidenceFreshnessPolicy = {
  maxControlPlaneAgeMs: number;
  maxProbeAgeMs: number;
  maxObservationSkewMs: number;
};

export type EndpointEvidenceInput = {
  expected: ExpectedWorkerIdentity;
  controlPlane: ControlPlaneSnapshot;
  probe: ProbeObservation;
  now: UnixMillis;
  freshness: EvidenceFreshnessPolicy;
};

export interface EndpointEvidenceEvaluator {
  evaluate(input: EndpointEvidenceInput): Promise<EndpointEvidenceDecision>;
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DIGEST_PATTERN = /^(?:sha256:)?[a-fA-F0-9]{64}$/;

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function validEndpoint(endpoint: unknown): endpoint is ExpectedEndpoint {
  if (typeof endpoint !== "object" || endpoint === null) return false;
  const candidate = endpoint as ExpectedEndpoint;
  return candidate.scheme === "wss" &&
    typeof candidate.hostname === "string" && candidate.hostname.length > 0 &&
    !candidate.hostname.includes("/") &&
    Number.isSafeInteger(candidate.port) && candidate.port >= 1 && candidate.port <= 65535 &&
    typeof candidate.path === "string" && candidate.path.startsWith("/") &&
    !candidate.path.includes("#") &&
    typeof candidate.tlsServerName === "string" && candidate.tlsServerName.length > 0 &&
    typeof candidate.hostHeader === "string" && candidate.hostHeader.length > 0;
}

function validExpectedIdentity(expected: unknown): expected is ExpectedWorkerIdentity {
  if (typeof expected !== "object" || expected === null) return false;
  const candidate = expected as ExpectedWorkerIdentity;
  return validId(candidate.workerId) &&
    validId(candidate.accountId) &&
    validId(candidate.scriptName) &&
    validEndpoint(candidate.endpoint) &&
    (candidate.expectedArtifactDigest === undefined ||
      DIGEST_PATTERN.test(candidate.expectedArtifactDigest));
}

function validFreshness(policy: unknown): policy is EvidenceFreshnessPolicy {
  if (typeof policy !== "object" || policy === null) return false;
  const candidate = policy as EvidenceFreshnessPolicy;
  return [candidate.maxControlPlaneAgeMs, candidate.maxProbeAgeMs, candidate.maxObservationSkewMs]
    .every(value => Number.isSafeInteger(value) && value > 0);
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function endpointCanonicalValue(endpoint: ExpectedEndpoint): string {
  return JSON.stringify([
    endpoint.scheme,
    endpoint.hostname.toLowerCase(),
    endpoint.port,
    endpoint.path,
    endpoint.tlsServerName.toLowerCase(),
    endpoint.hostHeader.toLowerCase()
  ]);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function endpointDestinationFingerprint(
  endpoint: ExpectedEndpoint
): Promise<string> {
  if (!validEndpoint(endpoint)) throw new Error("invalid_endpoint");
  return sha256Hex("VIRAN\\0ENDPOINT_FINGERPRINT\\0v1\\0" + endpointCanonicalValue(endpoint));
}

function decision(
  status: EndpointEvidenceStatus,
  activeVersions: TrafficAllocation[],
  failureCode: EvidenceFailureCode,
  controlPlane?: ControlPlaneSnapshot,
  probe?: ProbeObservation
): EndpointEvidenceDecision {
  return {
    status,
    activeVersions: activeVersions.map(item => ({ ...item })),
    ...(controlPlane && typeof controlPlane === "object" ? {
      ...(controlPlane.activeDeployment &&
          typeof controlPlane.activeDeployment === "object" &&
          typeof controlPlane.activeDeployment.deploymentId === "string"
        ? { deploymentId: controlPlane.activeDeployment.deploymentId }
        : {}),
      ...(typeof controlPlane.observedAt === "number"
        ? { controlPlaneObservedAt: controlPlane.observedAt }
        : {})
    } : {}),
    ...(probe ? { probeObservedAt: probe.observedAt } : {}),
    failureCode
  };
}

function validAllocations(versions: TrafficAllocation[]): boolean {
  return Array.isArray(versions) &&
    versions.length > 0 &&
    versions.every(item =>
      typeof item === "object" &&
      item !== null &&
      validId(item.versionId) &&
      typeof item.percentage === "number" &&
      Number.isFinite(item.percentage) &&
      item.percentage >= 0 &&
      item.percentage <= 100
    );
}

export class StrictEndpointEvidenceEvaluator implements EndpointEvidenceEvaluator {
  async evaluate(input: EndpointEvidenceInput): Promise<EndpointEvidenceDecision> {
    const activeVersions = Array.isArray(input?.controlPlane?.activeDeployment?.versions)
      ? input.controlPlane.activeDeployment.versions.map(item => ({ ...item }))
      : [];

    if (!input || !validExpectedIdentity(input.expected) ||
        !input.controlPlane || !input.probe ||
        !validTimestamp(input.now) ||
        !validFreshness(input.freshness)) {
      return decision("endpoint_unknown", activeVersions, "CONTROL_PLANE_MALFORMED");
    }

    const { expected, controlPlane, probe, now, freshness } = input;

    if (!validId(controlPlane.accountId) ||
        !validId(controlPlane.scriptName) ||
        !validTimestamp(controlPlane.observedAt) ||
        !validId(controlPlane.activeDeployment?.deploymentId) ||
        !validAllocations(controlPlane.activeDeployment.versions)) {
      return decision("endpoint_unknown", activeVersions, "CONTROL_PLANE_MALFORMED", controlPlane, probe);
    }

    if (controlPlane.accountId !== expected.accountId ||
        controlPlane.scriptName !== expected.scriptName) {
      return decision("endpoint_unhealthy", activeVersions, "IDENTITY_MISMATCH", controlPlane, probe);
    }

    if (controlPlane.activeDeployment.versions.length !== 1 ||
        controlPlane.activeDeployment.versions[0].percentage !== 100) {
      return decision("endpoint_unknown", activeVersions, "DEPLOYMENT_NOT_SINGLE_VERSION", controlPlane, probe);
    }

    if (!validId(probe.probeId) ||
        !validTimestamp(probe.observedAt) ||
        typeof probe.destinationFingerprint !== "string" ||
        !["passed", "failed"].includes(probe.tls) ||
        !["passed", "failed"].includes(probe.websocketUpgrade) ||
        !["matched", "mismatched", "expired", "missing"].includes(probe.challenge)) {
      return decision("endpoint_unknown", activeVersions, "PROBE_UNAVAILABLE", controlPlane, probe);
    }

    if (probe.tls === "failed") {
      return decision("endpoint_unhealthy", activeVersions, "TLS_FAILED", controlPlane, probe);
    }
    if (probe.websocketUpgrade === "failed") {
      return decision("endpoint_unhealthy", activeVersions, "WEBSOCKET_UPGRADE_FAILED", controlPlane, probe);
    }
    if (probe.challenge !== "matched") {
      return decision("endpoint_unhealthy", activeVersions, "CHALLENGE_INVALID", controlPlane, probe);
    }

    const expectedFingerprint = await endpointDestinationFingerprint(expected.endpoint);
    if (probe.destinationFingerprint !== expectedFingerprint) {
      return decision("endpoint_unhealthy", activeVersions, "PROBE_TARGET_MISMATCH", controlPlane, probe);
    }
    if (probe.reportedWorkerId !== expected.workerId) {
      return decision("endpoint_unhealthy", activeVersions, "RUNTIME_IDENTITY_MISMATCH", controlPlane, probe);
    }

    const activeVersion = controlPlane.activeDeployment.versions[0];
    if (probe.reportedRuntimeRevision !== activeVersion.versionId) {
      return decision("endpoint_unhealthy", activeVersions, "REVISION_MISMATCH", controlPlane, probe);
    }

    if (expected.expectedArtifactDigest !== undefined) {
      const versionSnapshots = Array.isArray(controlPlane.versions)
        ? controlPlane.versions
        : [];
      const version = versionSnapshots.find(item =>
        typeof item === "object" &&
        item !== null &&
        item.versionId === activeVersion.versionId
      );
      const normalizeDigest = (value: string) => value.toLowerCase().replace(/^sha256:/, "");
      if (!version || typeof version.metadataArtifactDigest !== "string" ||
          !DIGEST_PATTERN.test(version.metadataArtifactDigest) ||
          normalizeDigest(version.metadataArtifactDigest) !== normalizeDigest(expected.expectedArtifactDigest)) {
        return decision("endpoint_unhealthy", activeVersions, "ARTIFACT_MISMATCH", controlPlane, probe);
      }
    }

    const controlPlaneAge = now - controlPlane.observedAt;
    const probeAge = now - probe.observedAt;
    const observationSkew = Math.abs(controlPlane.observedAt - probe.observedAt);
    if (controlPlaneAge < 0 || probeAge < 0 ||
        controlPlaneAge > freshness.maxControlPlaneAgeMs ||
        probeAge > freshness.maxProbeAgeMs ||
        observationSkew > freshness.maxObservationSkewMs) {
      return decision("endpoint_unknown", activeVersions, "EVIDENCE_STALE", controlPlane, probe);
    }

    const revisionId = await sha256Hex([
      "VIRAN\\0ENDPOINT_EVIDENCE_REVISION\\0v1\\0",
      expected.workerId,
      expected.accountId,
      expected.scriptName,
      controlPlane.activeDeployment.deploymentId,
      activeVersion.versionId,
      expected.expectedArtifactDigest ?? "",
      expectedFingerprint
    ].join("\\0"));

    return {
      status: "endpoint_verified",
      revisionId,
      deploymentId: controlPlane.activeDeployment.deploymentId,
      activeVersions,
      controlPlaneObservedAt: controlPlane.observedAt,
      probeObservedAt: probe.observedAt,
      expiresAt: Math.min(
        controlPlane.observedAt + freshness.maxControlPlaneAgeMs,
        probe.observedAt + freshness.maxProbeAgeMs
      )
    };
  }
}
