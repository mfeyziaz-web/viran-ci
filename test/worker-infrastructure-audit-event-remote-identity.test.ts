import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_200_000;

describe("Worker infrastructure audit event remote identity integrity", () => {
  it("rejects audit events that claim a different persisted remote identity", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const accountId = "audit-remote-account-" + suffix;
    const workerId = "audit-remote-worker-" + suffix;
    const operationId = "audit-remote-operation-" + suffix;
    const remoteWorkerId = "cloudflare-worker-" + suffix;
    const remoteVersionId = "497f6eca-6276-4993-bfeb-53cbbbba6f08";
    const remoteDeploymentId = "597f6eca-6276-4993-bfeb-53cbbbba6f09";

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(accountId, "audit-remote-label", "audit-remote-cf-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(workerId, accountId, "audit-remote-worker-" + suffix, NOW, NOW)
    ]);

    const created = await createWorkerInfrastructureOperation(db, {
      id: operationId,
      workerId,
      accountId,
      operationType: "deployment_create",
      idempotencyKey: "audit-remote-key-" + suffix,
      requestFingerprint: "c".repeat(64),
      operationMarker: "VIRAN remote identity audit test",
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

    const forgedIdentities = [
      { column: "remote_worker_id", value: "forged-worker-" + suffix },
      { column: "remote_version_id", value: "697f6eca-6276-4993-bfeb-53cbbbba6f10" },
      { column: "remote_deployment_id", value: "797f6eca-6276-4993-bfeb-53cbbbba6f11" }
    ] as const;

    for (const forged of forgedIdentities) {
      await expect(db.prepare(`
        INSERT INTO worker_infrastructure_operation_events (
          id, operation_id, sequence_number, event_type, from_state, to_state,
          remote_worker_id, remote_version_id, remote_deployment_id, created_at
        ) VALUES (?, ?, 3, 'remote_observed', 'running', 'running', ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID(),
        operationId,
        forged.column === "remote_worker_id" ? forged.value : remoteWorkerId,
        forged.column === "remote_version_id" ? forged.value : remoteVersionId,
        forged.column === "remote_deployment_id" ? forged.value : remoteDeploymentId,
        NOW + 2
      ).run()).rejects.toThrow();
    }

    const events = await db.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState,
             remote_worker_id AS remoteWorkerId,
             remote_version_id AS remoteVersionId,
             remote_deployment_id AS remoteDeploymentId
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
       ORDER BY sequence_number
    `).bind(operationId).all();
    expect(events.results).toHaveLength(2);
    expect(events.results[1]).toMatchObject({
      sequenceNumber: 2,
      fromState: "queued",
      toState: "running",
      remoteWorkerId,
      remoteVersionId,
      remoteDeploymentId
    });
  });
});
