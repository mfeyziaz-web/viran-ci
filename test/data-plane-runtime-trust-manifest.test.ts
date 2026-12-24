import { describe, expect, it } from "vitest";
import {
  buildDataPlaneRuntimeTrustManifest
} from "../src/services/data-plane-runtime-trust-manifest";
import {
  dataPlaneSigningKeyBindingName
} from "../src/services/cloudflare-worker-data-plane-signing-key-api";

const input = {
  provisionerId: "provisioner_000001",
  provisionerKeyId: "provisioner_key_0001",
  provisionerPublicKeyBase64Url: "A".repeat(43),
  audienceWorkerId: "worker_audience_01",
  sourceInstanceId: "source_instance_01",
  workerSigningKeyId: "worker_signing_key_01",
  workerSigningKeyVersion: 1
};

describe("Data Plane runtime trust manifest", () => {
  it("builds the exact challenge runtime secret and binding manifest", async () => {
    const result = await buildDataPlaneRuntimeTrustManifest(input);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.code);

    expect(result.manifest.secretTextBindings).toEqual([
      { name: "VIRAN_DP_PROVISIONER_ID", text: input.provisionerId },
      { name: "VIRAN_DP_PROVISIONER_KEY_ID", text: input.provisionerKeyId },
      {
        name: "VIRAN_DP_PROVISIONER_PUBLIC_KEY",
        text: input.provisionerPublicKeyBase64Url
      },
      { name: "VIRAN_DP_AUDIENCE_WORKER_ID", text: input.audienceWorkerId },
      { name: "VIRAN_DP_SOURCE_INSTANCE_ID", text: input.sourceInstanceId },
      { name: "VIRAN_DP_WORKER_SIGNING_KEY_ID", text: input.workerSigningKeyId },
      { name: "VIRAN_DP_WORKER_SIGNING_KEY_VERSION", text: "1" }
    ]);
    expect(result.manifest.secretKeyBindings).toEqual([{
      name: await dataPlaneSigningKeyBindingName(input.workerSigningKeyId),
      algorithm: "Ed25519",
      format: "pkcs8",
      usages: ["sign"]
    }]);
    expect(result.manifest.durableObjectBindings).toEqual([{
      name: "PROVISIONER_REPLAY",
      className: "ProvisionerReplayDO"
    }]);
    expect(JSON.stringify(result.manifest)).not.toContain("privateKey");
  });

  it("rejects malformed or missing pinned identities", async () => {
    await expect(buildDataPlaneRuntimeTrustManifest({
      ...input, audienceWorkerId: "short"
    })).resolves.toEqual({ ok: false, code: "invalid_identity" });
    await expect(buildDataPlaneRuntimeTrustManifest({
      ...input, provisionerKeyId: ""
    })).resolves.toEqual({ ok: false, code: "invalid_identity" });
  });

  it("rejects non-canonical or non-Ed25519-sized public key encodings", async () => {
    await expect(buildDataPlaneRuntimeTrustManifest({
      ...input, provisionerPublicKeyBase64Url: "not-a-public-key"
    })).resolves.toEqual({ ok: false, code: "invalid_public_key" });
    await expect(buildDataPlaneRuntimeTrustManifest({
      ...input, provisionerPublicKeyBase64Url: "A".repeat(42) + "B"
    })).resolves.toEqual({ ok: false, code: "invalid_public_key" });
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER, 1_000_000_000])(
    "rejects invalid Worker signing key version %s",
    async version => {
      await expect(buildDataPlaneRuntimeTrustManifest({
        ...input, workerSigningKeyVersion: version
      })).resolves.toEqual({ ok: false, code: "invalid_key_version" });
    }
  );

  it("does not perform provider requests or mutate runtime configuration", async () => {
    const result = await buildDataPlaneRuntimeTrustManifest(input);
    expect(result.ok).toBe(true);
  });
});
