import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createWorkerInfrastructureOperation,
  getWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_000_000;

async function seedWorker(prefix: string): Promise<{ workerId: string; accountId: string }> {
  const db = env.PRODUCTION_MIGRATION_DB;
  const accountId = prefix + "-account";
  const workerId = prefix + "-worker";
  await db.batch([
    db.prepare(`
      INSERT INTO cloudflare_accounts (
        id, label, cloudflare_account_id, status, api_token_ciphertext,
        token_key_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
    `).bind(accountId, prefix + "-label", prefix + "-cf-account", NOW, NOW),
    db.prepare(`
      INSERT INTO workers (
        id, account_id, worker_name, service_url, status,
        protocol_capabilities_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
    `).bind(workerId, accountId, prefix + "-name", NOW, NOW)
  ]);
  return { workerId, accountId };
}

describe("Worker infrastructure terminal state immutability", () => {
  it.each(["succeeded", "failed", "cancelled"] as const)(
    "prevents a %s operation from returning to a non-terminal state",
    async terminalState => {
      const prefix = "infra-terminal-immutable-" + terminalState + "-" + crypto.randomUUID();
      const worker = await seedWorker(prefix);
      const operationId = "infra-op-" + crypto.randomUUID();
      const created = await createWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
        id: operationId,
        workerId: worker.workerId,
        accountId: worker.accountId,
        operationType: "deployment_create",
        idempotencyKey: "terminal-key-" + crypto.randomUUID(),
        requestFingerprint: "a".repeat(64),
        operationMarker: "VIRAN terminal immutability test",
        now: NOW
      });
      expect(created.status).toBe("created");

      if (terminalState === "cancelled") {
        const cancelled = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
          operationId, expectedState: "queued", nextState: "cancelled", now: NOW + 1
        });
        expect(cancelled).toMatchObject({
          status: "updated",
          operation: { state: "cancelled", completedAt: NOW + 1 }
        });
      } else {
        const started = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
          operationId, expectedState: "queued", nextState: "running", now: NOW + 1
        });
        expect(started).toMatchObject({ status: "updated", operation: { state: "running" } });

        const completed = await transitionWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, {
          operationId,
          expectedState: "running",
          nextState: terminalState,
          now: NOW + 2,
          ...(terminalState === "failed" ? { safeErrorCode: "deployment_create_failed" } : {})
        });
        expect(completed).toMatchObject({
          status: "updated",
          operation: { state: terminalState, completedAt: NOW + 2 }
        });
      }

      const before = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, operationId);
      expect(before?.state).toBe(terminalState);

      // Exercise the database trigger directly, bypassing the service layer.
      await expect(env.PRODUCTION_MIGRATION_DB.prepare(`
        UPDATE worker_infrastructure_operations
           SET state = 'running', completed_at = NULL, updated_at = ?
         WHERE id = ?
      `).bind(NOW + 3, operationId).run()).rejects.toThrow();

      const after = await getWorkerInfrastructureOperation(env.PRODUCTION_MIGRATION_DB, operationId);
      expect(after).toMatchObject({
        id: operationId,
        state: terminalState,
        completedAt: before?.completedAt,
        updatedAt: before?.updatedAt
      });

      const events = await env.PRODUCTION_MIGRATION_DB.prepare(`
        SELECT sequence_number AS sequenceNumber, from_state AS fromState,
               to_state AS toState
          FROM worker_infrastructure_operation_events
         WHERE operation_id = ? ORDER BY sequence_number
      `).bind(operationId).all<{ sequenceNumber: number; fromState: string | null; toState: string }>();
      expect(events.results.at(-1)?.toState).toBe(terminalState);
      expect(events.results).toHaveLength(terminalState === "cancelled" ? 2 : 3);
    }
  );
});
