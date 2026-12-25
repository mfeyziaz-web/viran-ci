import { describe, expect, it } from "vitest";
import {
  StrictEndpointEvidenceEvaluator,
  endpointDestinationFingerprint,
  type ControlPlaneSnapshot,
  type EndpointEvidenceInput,
  type ExpectedWorkerIdentity,
  type ProbeObservation
} from "../src/services/endpoint-evidence";

const now = 1_800_000_000_000;

const expected: ExpectedWorkerIdentity = {
  workerId: "worker-viran-01",
  accountId: "account-viran-01",
  scriptName: "viran-edge",
  endpoint: {
    scheme: "wss",
    hostname: "edge.example.test",
    port: 443,
    path: "/vless",
    tlsServerName: "edge.example.test",
    hostHeader: "edge.example.test"
  }
};

async function fixtures(): Promise<EndpointEvidenceInput> {
  const fingerprint = await endpointDestinationFingerprint(expected.endpoint);
  const controlPlane: ControlPlaneSnapshot = {
    accountId: expected.accountId,
    scriptName: expected.scriptName,
    observedAt: now - 1_000,
    activeDeployment: {
      deploymentId: "deployment-01",
      versions: [{ versionId: "version-01", percentage: 100 }]
    },
    versions: [{ versionId: "version-01", metadataArtifactDigest: "a".repeat(64) }]
  };
  const probe: ProbeObservation = {
    probeId: "probe-01",
    observedAt: now - 500,
    destinationFingerprint: fingerprint,
    tls: "passed",
    websocketUpgrade: "passed",
    challenge: "matched",
    reportedWorkerId: expected.workerId,
    reportedRuntimeRevision: "version-01"
  };
  return {
    expected,
    controlPlane,
    probe,
    now,
    freshness: {
      maxControlPlaneAgeMs: 30_000,
      maxProbeAgeMs: 10_000,
      maxObservationSkewMs: 5_000
    }
  };
}

describe("StrictEndpointEvidenceEvaluator", () => {
  const evaluator = new StrictEndpointEvidenceEvaluator();

  it("verifies matching control-plane and probe evidence", async () => {
    const input = await fixtures();
    const result = await evaluator.evaluate(input);
    expect(result.status).toBe("endpoint_verified");
    expect(result.revisionId).toMatch(/^[a-f0-9]{64}$/);
    expect(result.expiresAt).toBe(now + 9_500);
  });

  it("is deterministic for identical evidence", async () => {
    const input = await fixtures();
    expect(await evaluator.evaluate(input)).toEqual(await evaluator.evaluate(input));
  });

  it("does not mutate evidence inputs", async () => {
    const input = await fixtures();
    const before = structuredClone(input);
    await evaluator.evaluate(input);
    expect(input).toEqual(before);
  });

  it("rejects a deployment with multiple active versions", async () => {
    const input = await fixtures();
    input.controlPlane.activeDeployment.versions = [
      { versionId: "version-01", percentage: 50 },
      { versionId: "version-02", percentage: 50 }
    ];
    expect((await evaluator.evaluate(input)).failureCode).toBe("DEPLOYMENT_NOT_SINGLE_VERSION");
  });

  it("rejects a single version that does not receive 100 percent", async () => {
    const input = await fixtures();
    input.controlPlane.activeDeployment.versions[0].percentage = 99;
    expect((await evaluator.evaluate(input)).failureCode).toBe("DEPLOYMENT_NOT_SINGLE_VERSION");
  });

  it.each([-1, 101, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid traffic percentage %s",
    async percentage => {
      const input = await fixtures();
      input.controlPlane.activeDeployment.versions[0].percentage = percentage;
      expect((await evaluator.evaluate(input)).failureCode).toBe("CONTROL_PLANE_MALFORMED");
    }
  );

  it("rejects a missing version allocation", async () => {
    const input = await fixtures();
    input.controlPlane.activeDeployment.versions = [];
    expect((await evaluator.evaluate(input)).failureCode).toBe("CONTROL_PLANE_MALFORMED");
  });

  it("rejects an Account ID mismatch", async () => {
    const input = await fixtures();
    input.controlPlane.accountId = "different-account";
    expect((await evaluator.evaluate(input)).failureCode).toBe("IDENTITY_MISMATCH");
  });

  it("rejects a Script Name mismatch", async () => {
    const input = await fixtures();
    input.controlPlane.scriptName = "different-script";
    expect((await evaluator.evaluate(input)).failureCode).toBe("IDENTITY_MISMATCH");
  });

  it("rejects a destination fingerprint mismatch", async () => {
    const input = await fixtures();
    input.probe.destinationFingerprint = "wrong-fingerprint";
    expect((await evaluator.evaluate(input)).failureCode).toBe("PROBE_TARGET_MISMATCH");
  });

  it("rejects a Worker identity mismatch", async () => {
    const input = await fixtures();
    input.probe.reportedWorkerId = "other-worker";
    expect((await evaluator.evaluate(input)).failureCode).toBe("RUNTIME_IDENTITY_MISMATCH");
  });

  it("rejects a runtime revision mismatch", async () => {
    const input = await fixtures();
    input.probe.reportedRuntimeRevision = "old-version";
    expect((await evaluator.evaluate(input)).failureCode).toBe("REVISION_MISMATCH");
  });

  it("rejects an expected artifact digest mismatch", async () => {
    const input = await fixtures();
    input.expected.expectedArtifactDigest = "b".repeat(64);
    expect((await evaluator.evaluate(input)).failureCode).toBe("ARTIFACT_MISMATCH");
  });

  it("requires artifact evidence when an expected digest is configured", async () => {
    const input = await fixtures();
    input.expected.expectedArtifactDigest = "a".repeat(64);
    input.controlPlane.versions = [];
    expect((await evaluator.evaluate(input)).failureCode).toBe("ARTIFACT_MISMATCH");
  });

  it("rejects failed TLS even when the WebSocket flag says passed", async () => {
    const input = await fixtures();
    input.probe.tls = "failed";
    expect((await evaluator.evaluate(input)).failureCode).toBe("TLS_FAILED");
  });

  it("rejects failed WebSocket Upgrade", async () => {
    const input = await fixtures();
    input.probe.websocketUpgrade = "failed";
    expect((await evaluator.evaluate(input)).failureCode).toBe("WEBSOCKET_UPGRADE_FAILED");
  });

  it.each(["mismatched", "expired", "missing"] as const)(
    "rejects a %s challenge",
    async challenge => {
      const input = await fixtures();
      input.probe.challenge = challenge;
      expect((await evaluator.evaluate(input)).failureCode).toBe("CHALLENGE_INVALID");
    }
  );

  it("rejects stale control-plane evidence", async () => {
    const input = await fixtures();
    input.controlPlane.observedAt = now - 31_000;
    expect((await evaluator.evaluate(input)).failureCode).toBe("EVIDENCE_STALE");
  });

  it("rejects stale probe evidence", async () => {
    const input = await fixtures();
    input.probe.observedAt = now - 11_000;
    expect((await evaluator.evaluate(input)).failureCode).toBe("EVIDENCE_STALE");
  });

  it("rejects evidence observed too far apart", async () => {
    const input = await fixtures();
    input.probe.observedAt = now - 8_000;
    expect((await evaluator.evaluate(input)).failureCode).toBe("EVIDENCE_STALE");
  });

  it("rejects future-dated evidence", async () => {
    const input = await fixtures();
    input.probe.observedAt = now + 1;
    expect((await evaluator.evaluate(input)).failureCode).toBe("EVIDENCE_STALE");
  });

  it("rejects invalid freshness policy", async () => {
    const input = await fixtures();
    input.freshness.maxProbeAgeMs = 0;
    expect((await evaluator.evaluate(input)).failureCode).toBe("CONTROL_PLANE_MALFORMED");
  });

  it("does not verify a different deployment revision", async () => {
    const input = await fixtures();
    input.controlPlane.activeDeployment.deploymentId = "deployment-02";
    input.probe.reportedRuntimeRevision = "version-00";
    expect((await evaluator.evaluate(input)).status).toBe("endpoint_unhealthy");
  });


  it("fails closed for missing expected identity", async () => {
    const input = await fixtures();
    const malformed = { ...input, expected: undefined } as unknown as EndpointEvidenceInput;
    await expect(evaluator.evaluate(malformed)).resolves.toMatchObject({
      status: "endpoint_unknown",
      failureCode: "CONTROL_PLANE_MALFORMED"
    });
  });

  it("fails closed for malformed deployment objects", async () => {
    const input = await fixtures();
    const malformed = {
      ...input,
      controlPlane: { ...input.controlPlane, activeDeployment: null }
    } as unknown as EndpointEvidenceInput;
    await expect(evaluator.evaluate(malformed)).resolves.toMatchObject({
      status: "endpoint_unknown",
      failureCode: "CONTROL_PLANE_MALFORMED"
    });
  });

  it("fails closed for missing freshness policy", async () => {
    const input = await fixtures();
    const malformed = { ...input, freshness: undefined } as unknown as EndpointEvidenceInput;
    await expect(evaluator.evaluate(malformed)).resolves.toMatchObject({
      status: "endpoint_unknown",
      failureCode: "CONTROL_PLANE_MALFORMED"
    });
  });

  it("fails closed for malformed active version entries", async () => {
    const input = await fixtures();
    const malformed = {
      ...input,
      controlPlane: {
        ...input.controlPlane,
        activeDeployment: {
          ...input.controlPlane.activeDeployment,
          versions: [null]
        }
      }
    } as unknown as EndpointEvidenceInput;
    await expect(evaluator.evaluate(malformed)).resolves.toMatchObject({
      status: "endpoint_unknown",
      failureCode: "CONTROL_PLANE_MALFORMED"
    });
  });

  it("fails closed when artifact version evidence is not an array", async () => {
    const input = await fixtures();
    input.expected.expectedArtifactDigest = "a".repeat(64);
    const malformed = {
      ...input,
      controlPlane: { ...input.controlPlane, versions: {} }
    } as unknown as EndpointEvidenceInput;
    await expect(evaluator.evaluate(malformed)).resolves.toMatchObject({
      status: "endpoint_unhealthy",
      failureCode: "ARTIFACT_MISMATCH"
    });
  });

  it("fingerprints the complete endpoint tuple", async () => {
    const original = await endpointDestinationFingerprint(expected.endpoint);
    const changed = await endpointDestinationFingerprint({
      ...expected.endpoint,
      path: "/different"
    });
    expect(changed).not.toBe(original);
  });

  it("rejects an invalid endpoint before fingerprinting", async () => {
    await expect(endpointDestinationFingerprint({
      ...expected.endpoint,
      port: 70000
    })).rejects.toThrow("invalid_endpoint");
  });
});
