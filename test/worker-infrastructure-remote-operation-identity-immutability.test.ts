import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_400_000;

describe("Worker infrastructure remote operation identity immutability", () => {
  it("rejects changes to every remote identity after it has been recorded", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const accountId = "remote-immutable-account-" + suffix;
    const workerId = "remote-immutable-worker-" + suffix;
    const operationId = "remote-immutable-operation-" + suffix;
    const remoteWorkerId = "cloudflare-worker-" + suffix;
    const remoteVersionId = "897f6eca-6276-4993-bfeb-53cbbbba6f12";
    const remoteDeploymentId = "997f6eca-6276-4993-bfeb-53cbbbba6f13";

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(accountId, "remote-immutable-label", "remote-immutable-cf-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(workerId, accountId, "remote-immutable-worker-" + suffix, NOW, NOW)
    ]);

    const created = await createWorkerInfrastructureOperation(db, {
      id: operationId,
      workerId,
      accountId,
      operationType: "deployment_create",
      idempotencyKey: "remote-immutable-key-" + suffix,
      requestFingerprint: "e".repeat(64),
      operationMarker: "VIRAN remote operation identity immutability test",
      now: NOW
    });
    expect(created.status).toBe("created");

    const started = await transitionWorkerInfrastructureOperation(db, {
      operationId,
      expectedState: "queued",
      nextState: "running",
      now: NOW + 1,
      remoteWorkerId,
      remoteVersionId,
      remoteDeploymentId
    });
    expect(started).toMatchObject({
      status: "updated",
      operation: {
        state: "running",
        remoteWorkerId,
        remoteVersionId,
        remoteDeploymentId
      }
    });

    await expect(db.prepare(`
      UPDATE worker_infrastructure_operations
         SET remote_worker_id = ?
       WHERE id = ?
    `).bind("forged-worker-" + suffix, operationId).run()).rejects.toThrow();

    await expect(db.prepare(`
      UPDATE worker_infrastructure_operations
         SET remote_version_id = ?
       WHERE id = ?
    `).bind("a97f6eca-6276-4993-bfeb-53cbbbba6f14", operationId).run()).rejects.toThrow();

    await expect(db.prepare(`
      UPDATE worker_infrastructure_operations
         SET remote_deployment_id = ?
       WHERE id = ?
    `).bind("b97f6eca-6276-4993-bfeb-53cbbbba6f15", operationId).run()).rejects.toThrow();

    const persisted = await db.prepare(`
      SELECT remote_worker_id AS remoteWorkerId,
             remote_version_id AS remoteVersionId,
             remote_deployment_id AS remoteDeploymentId,
             state
        FROM worker_infrastructure_operations
       WHERE id = ?
    `).bind(operationId).first<{
      remoteWorkerId: string | null;
      remoteVersionId: string | null;
      remoteDeploymentId: string | null;
      state: string;
    }>();

    expect(persisted).toEqual({
      remoteWorkerId,
      remoteVersionId,
      remoteDeploymentId,
      state: "running"
    });
  });
});
