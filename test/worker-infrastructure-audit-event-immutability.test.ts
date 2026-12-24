import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createWorkerInfrastructureOperation } from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_100_000;

describe("Worker infrastructure operation audit event immutability", () => {
  it("rejects direct updates and deletes of audit events", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const accountId = "audit-immutable-account-" + suffix;
    const workerId = "audit-immutable-worker-" + suffix;
    const operationId = "audit-immutable-operation-" + suffix;

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(accountId, "audit-immutable-label", "audit-cf-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(workerId, accountId, "audit-worker-" + suffix, NOW, NOW)
    ]);

    const created = await createWorkerInfrastructureOperation(db, {
      id: operationId,
      workerId,
      accountId,
      operationType: "deployment_create",
      idempotencyKey: "audit-key-" + suffix,
      requestFingerprint: "b".repeat(64),
      operationMarker: "VIRAN audit immutability test",
      now: NOW
    });
    expect(created.status).toBe("created");

    const original = await db.prepare(`
      SELECT id, operation_id AS operationId, sequence_number AS sequenceNumber,
             event_type AS eventType, from_state AS fromState, to_state AS toState,
             created_at AS createdAt
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
    `).bind(operationId).first<{
      id: string;
      operationId: string;
      sequenceNumber: number;
      eventType: string;
      fromState: string | null;
      toState: string;
      createdAt: number;
    }>();
    expect(original).not.toBeNull();

    await expect(db.prepare(`
      UPDATE worker_infrastructure_operation_events
         SET to_state = 'running'
       WHERE id = ?
    `).bind(original!.id).run()).rejects.toThrow();

    await expect(db.prepare(`
      DELETE FROM worker_infrastructure_operation_events
       WHERE id = ?
    `).bind(original!.id).run()).rejects.toThrow();

    const after = await db.prepare(`
      SELECT id, operation_id AS operationId, sequence_number AS sequenceNumber,
             event_type AS eventType, from_state AS fromState, to_state AS toState,
             created_at AS createdAt
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
       ORDER BY sequence_number
    `).bind(operationId).all();
    expect(after.results).toHaveLength(1);
    expect(after.results[0]).toEqual(original);

    const chain = await db.prepare(`
      SELECT COUNT(*) AS count
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
    `).bind(operationId).first<{ count: number }>();
    expect(chain?.count).toBe(1);
  });
});
