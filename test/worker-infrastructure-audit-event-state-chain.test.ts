import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createWorkerInfrastructureOperation,
  transitionWorkerInfrastructureOperation
} from "../src/services/worker-infrastructure-operations";

const NOW = 1_800_000_300_000;

describe("Worker infrastructure audit event state-chain integrity", () => {
  it("rejects an event whose from_state does not match the previous event", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const accountId = "audit-chain-account-" + suffix;
    const workerId = "audit-chain-worker-" + suffix;
    const operationId = "audit-chain-operation-" + suffix;

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(accountId, "audit-chain-label", "audit-chain-cf-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(workerId, accountId, "audit-chain-worker-" + suffix, NOW, NOW)
    ]);

    const created = await createWorkerInfrastructureOperation(db, {
      id: operationId,
      workerId,
      accountId,
      operationType: "deployment_create",
      idempotencyKey: "audit-chain-key-" + suffix,
      requestFingerprint: "d".repeat(64),
      operationMarker: "VIRAN audit state-chain test",
      now: NOW
    });
    expect(created.status).toBe("created");

    const started = await transitionWorkerInfrastructureOperation(db, {
      operationId,
      expectedState: "queued",
      nextState: "running",
      now: NOW + 1
    });
    expect(started.status).toBe("updated");

    await expect(db.prepare(`
      INSERT INTO worker_infrastructure_operation_events (
        id, operation_id, sequence_number, event_type, from_state, to_state, created_at
      ) VALUES (?, ?, 3, 'remote_observed', 'reconciling', 'running', ?)
    `).bind(crypto.randomUUID(), operationId, NOW + 2).run()).rejects.toThrow();

    const events = await db.prepare(`
      SELECT sequence_number AS sequenceNumber, event_type AS eventType,
             from_state AS fromState, to_state AS toState
        FROM worker_infrastructure_operation_events
       WHERE operation_id = ?
       ORDER BY sequence_number
    `).bind(operationId).all();

    expect(events.results).toEqual([
      { sequenceNumber: 1, eventType: "created", fromState: null, toState: "queued" },
      { sequenceNumber: 2, eventType: "state_changed", fromState: "queued", toState: "running" }
    ]);
  });
});
