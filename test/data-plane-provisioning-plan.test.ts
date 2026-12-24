import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  prepareDataPlaneProvisioning
} from "../src/services/data-plane-provisioning-plan";
import {
  buildDataPlaneRuntimeTrustManifest
} from "../src/services/data-plane-runtime-trust-manifest";

type TestEnv = { PRODUCTION_MIGRATION_DB: D1Database };
const db = (env as typeof env & TestEnv).PRODUCTION_MIGRATION_DB;

function id(): string {
  return crypto.randomUUID();
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/g, "");
}

async function createSource(): Promise<{
  accountId: string;
  workerId: string;
  sourceInstanceId: string;
}> {
  const now = Date.now();
  const accountId = id();
  const workerId = id();
  const sourceInstanceId = id();

  await db.prepare(`
    INSERT INTO cloudflare_accounts (
      id, label, cloudflare_account_id, status,
      api_token_ciphertext, token_key_version, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', 'test-ciphertext-only', 1, ?, ?)
  `).bind(accountId, "plan-" + accountId, id(), now, now).run();

  await db.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status,
      protocol_capabilities_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', '{}', ?, ?)
  `).bind(workerId, accountId, "worker-" + workerId, now, now).run();

  await db.prepare(`
    INSERT INTO data_plane_source_instances (
      source_instance_id, account_id, worker_id, status, created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', ?, ?)
  `).bind(sourceInstanceId, accountId, workerId, now, now).run();

  return { accountId, workerId, sourceInstanceId };
}

async function makeManifest(sourceInstanceId: string, workerId: string) {
  const publicKeyBytes = crypto.getRandomValues(new Uint8Array(32));
  const result = await buildDataPlaneRuntimeTrustManifest({
    provisionerId: "provisioner_000001",
    provisionerKeyId: "provisioner_key_0001",
    provisionerPublicKeyBase64Url: base64Url(publicKeyBytes),
    audienceWorkerId: workerId,
    sourceInstanceId,
    workerSigningKeyId: "worker_signing_key_01",
    workerSigningKeyVersion: 1
  });
  if (!result.ok) throw new Error(result.code);
  return result.manifest;
}

describe("Data Plane provisioning plan", () => {
  it("fingerprints Secret Text values and journals all nine bindings without persisting values", async () => {
    const source = await createSource();
    const operationId = id();
    const manifest = await makeManifest(source.sourceInstanceId, source.workerId);

    const result = await prepareDataPlaneProvisioning({ DB: db }, {
      operationId,
      sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId,
      nowMs: Date.now(),
      manifest
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toHaveLength(9);
    expect(result.value.every(step => step.status === "planned")).toBe(true);

    const secretSteps = result.value.filter(step => step.bindingKind === "secret_text");
    expect(secretSteps).toHaveLength(7);
    for (const binding of manifest.secretTextBindings) {
      const row = secretSteps.find(step => step.bindingName === binding.name);
      const digest = await crypto.subtle.digest(
        "SHA-256", new TextEncoder().encode(binding.text)
      );
      const expected = Array.from(new Uint8Array(digest), byte =>
        byte.toString(16).padStart(2, "0")
      ).join("");
      expect(row?.desiredValueSha256).toBe(expected);
    }

    const keyStep = result.value.find(step => step.bindingKind === "secret_key");
    expect(keyStep?.bindingName).toMatch(/^VIRAN_DP_SK_[A-F0-9]{32}$/);
    expect(keyStep?.desiredValueSha256).toBeNull();

    const replayStep = result.value.find(step => step.bindingKind === "durable_object");
    expect(replayStep?.bindingName).toBe("PROVISIONER_REPLAY");
    expect(replayStep?.desiredValueSha256).toBeNull();

    const persisted = await db.prepare(`
      SELECT binding_name, desired_value_sha256
        FROM data_plane_provisioning_journal WHERE operation_id = ?
    `).bind(operationId).all<{ binding_name: string; desired_value_sha256: string | null }>();
    expect(persisted.results).toHaveLength(9);
    expect(persisted.results.every(row =>
      Object.keys(row).sort().join(",") === "binding_name,desired_value_sha256"
    )).toBe(true);
    for (const binding of manifest.secretTextBindings) {
      if (binding.text.length < 16) continue;
      expect(JSON.stringify(persisted.results)).not.toContain(binding.text);
    }
  });

  it("is idempotent for the same operation and rejects changed desired values", async () => {
    const source = await createSource();
    const operationId = id();
    const manifest = await makeManifest(source.sourceInstanceId, source.workerId);
    const input = {
      operationId, sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: Date.now(), manifest
    };

    const first = await prepareDataPlaneProvisioning({ DB: db }, input);
    expect(first.ok).toBe(true);
    const replay = await prepareDataPlaneProvisioning({ DB: db }, {
      ...input, nowMs: input.nowMs + 1
    });
    expect(replay.ok).toBe(true);

    const changed = {
      ...manifest,
      secretTextBindings: manifest.secretTextBindings.map(binding =>
        binding.name === "VIRAN_DP_PROVISIONER_ID"
          ? { ...binding, text: "provisioner_changed_0001" }
          : binding
      )
    };
    await expect(prepareDataPlaneProvisioning({ DB: db }, {
      ...input, manifest: changed, nowMs: input.nowMs + 2
    })).resolves.toEqual({ ok: false, code: "idempotency_conflict" });
  });

  it("rejects mismatched Source and Worker identities before creating journal rows", async () => {
    const source = await createSource();
    const manifest = await makeManifest(source.sourceInstanceId, source.workerId);
    const operationId = id();

    await expect(prepareDataPlaneProvisioning({ DB: db }, {
      operationId,
      sourceInstanceId: source.sourceInstanceId,
      workerId: id(),
      nowMs: Date.now(),
      manifest
    })).resolves.toEqual({ ok: false, code: "manifest_identity_mismatch" });

    const rows = await db.prepare(`
      SELECT COUNT(*) AS count FROM data_plane_provisioning_journal
       WHERE operation_id = ?
    `).bind(operationId).first<{ count: number }>();
    expect(rows?.count).toBe(0);
  });

  it("rejects unexpected binding names, key capabilities, and Durable Object classes", async () => {
    const source = await createSource();
    const manifest = await makeManifest(source.sourceInstanceId, source.workerId);
    const base = {
      operationId: id(), sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: Date.now()
    };

    await expect(prepareDataPlaneProvisioning({ DB: db }, {
      ...base,
      manifest: {
        ...manifest,
        secretTextBindings: [
          ...manifest.secretTextBindings.slice(0, 6),
          { name: "VIRAN_DP_UNEXPECTED", text: "value" }
        ]
      }
    })).resolves.toEqual({ ok: false, code: "invalid_manifest" });

    await expect(prepareDataPlaneProvisioning({ DB: db }, {
      ...base,
      manifest: {
        ...manifest,
        secretKeyBindings: [{
          ...manifest.secretKeyBindings[0],
          usages: ["sign", "verify"] as unknown as readonly ["sign"]
        }]
      }
    })).resolves.toEqual({ ok: false, code: "invalid_manifest" });

    await expect(prepareDataPlaneProvisioning({ DB: db }, {
      ...base,
      manifest: {
        ...manifest,
        durableObjectBindings: [{
          name: "PROVISIONER_REPLAY",
          className: "UnexpectedClass"
        }] as unknown as typeof manifest.durableObjectBindings
      }
    })).resolves.toEqual({ ok: false, code: "invalid_manifest" });
  });
});
