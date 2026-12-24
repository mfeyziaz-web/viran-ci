import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  claimDataPlaneProvisioningStep,
  createDataPlaneProvisioningJournal,
  reconcileDataPlaneProvisioningStep,
  recordDataPlaneProvisioningOutcome
} from "../src/services/data-plane-provisioning-journal";

type TestEnv = { PRODUCTION_MIGRATION_DB: D1Database };
const db = (env as typeof env & TestEnv).PRODUCTION_MIGRATION_DB;

function id(): string {
  return crypto.randomUUID();
}

async function createProvisioningSource(): Promise<{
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
  `).bind(accountId, "journal-" + accountId, id(), now, now).run();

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

describe("Data Plane provisioning journal", () => {
  it("persists each binding step and requires reconciliation after an ambiguous provider result", async () => {
    const source = await createProvisioningSource();
    const operationId = id();
    const now = Date.now();
    const steps = [
      {
        bindingName: "VIRAN_DP_PROVISIONER_ID",
        bindingKind: "secret_text" as const,
        desiredValueSha256: "a".repeat(64)
      },
      {
        bindingName: "VIRAN_DP_WORKER_SIGNING_KEY_0123456789ABCDEF",
        bindingKind: "secret_key" as const
      },
      {
        bindingName: "PROVISIONER_REPLAY",
        bindingKind: "durable_object" as const
      }
    ];

    const created = await createDataPlaneProvisioningJournal({ DB: db }, {
      operationId, sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: now, steps
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value).toHaveLength(3);
    expect(created.value.every(step => step.status === "planned")).toBe(true);
    expect(JSON.stringify(created.value)).not.toContain("secret-value");

    const replay = await createDataPlaneProvisioningJournal({ DB: db }, {
      operationId, sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: now + 1, steps
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.value).toHaveLength(3);

    const conflict = await createDataPlaneProvisioningJournal({ DB: db }, {
      operationId, sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: now + 2, steps: [steps[0]]
    });
    expect(conflict).toEqual({ ok: false, code: "idempotency_conflict" });

    const firstClaim = await claimDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName: steps[0].bindingName, nowMs: now + 10
    });
    expect(firstClaim.ok).toBe(true);
    if (!firstClaim.ok) return;
    expect(firstClaim.value.status).toBe("applying");
    expect(firstClaim.value.attemptCount).toBe(1);

    const unknown = await recordDataPlaneProvisioningOutcome({ DB: db }, {
      operationId, bindingName: steps[0].bindingName,
      outcome: "outcome_unknown", resultCode: "provider_outcome_unknown",
      nowMs: now + 20
    });
    expect(unknown.ok).toBe(true);
    if (unknown.ok) expect(unknown.value.status).toBe("outcome_unknown");

    const blockedRetry = await claimDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName: steps[0].bindingName, nowMs: now + 30
    });
    expect(blockedRetry).toEqual({ ok: false, code: "step_not_claimable" });

    // A listed write-only Secret is only present_unverifiable, never proof of value equality.
    const rejectedPresent = await reconcileDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName: steps[0].bindingName,
      observation: "confirmed_present", nowMs: now + 35
    } as never);
    expect(rejectedPresent).toEqual({ ok: false, code: "invalid_input" });

    const stillUnknown = await db.prepare(`
      SELECT status FROM data_plane_provisioning_journal
       WHERE operation_id = ? AND binding_name = ?
    `).bind(operationId, steps[0].bindingName).first<{ status: string }>();
    expect(stillUnknown?.status).toBe("outcome_unknown");

    const reconciledAbsent = await reconcileDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName: steps[0].bindingName,
      observation: "confirmed_absent", nowMs: now + 40
    });
    expect(reconciledAbsent.ok).toBe(true);
    if (!reconciledAbsent.ok) return;
    expect(reconciledAbsent.value.status).toBe("planned");
    expect(reconciledAbsent.value.reconciledAt).toBe(now + 40);

    const secondClaim = await claimDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName: steps[0].bindingName, nowMs: now + 50
    });
    expect(secondClaim.ok).toBe(true);

    const applied = await recordDataPlaneProvisioningOutcome({ DB: db }, {
      operationId, bindingName: steps[0].bindingName,
      outcome: "applied", resultCode: "provider_confirmed", nowMs: now + 60
    });
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.value.status).toBe("applied");
      expect(applied.value.appliedAt).toBe(now + 60);
      expect(applied.value.attemptCount).toBe(2);
    }

    const noReapply = await claimDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName: steps[0].bindingName, nowMs: now + 70
    });
    expect(noReapply).toEqual({ ok: false, code: "step_not_claimable" });
  });

  it("validates journal input, hashes, duplicate names, and Durable Object metadata", async () => {
    const source = await createProvisioningSource();
    const base = {
      operationId: id(), sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: Date.now()
    };

    await expect(createDataPlaneProvisioningJournal({ DB: db }, {
      ...base,
      steps: [{
        bindingName: "VIRAN_DP_BAD", bindingKind: "secret_text",
        desiredValueSha256: "not-a-hash"
      }]
    })).resolves.toEqual({ ok: false, code: "invalid_input" });

    await expect(createDataPlaneProvisioningJournal({ DB: db }, {
      ...base,
      steps: [
        { bindingName: "VIRAN_DP_DUPLICATE", bindingKind: "secret_text" },
        { bindingName: "VIRAN_DP_DUPLICATE", bindingKind: "secret_text" }
      ]
    })).resolves.toEqual({ ok: false, code: "invalid_input" });

    await expect(createDataPlaneProvisioningJournal({ DB: db }, {
      ...base,
      steps: [{
        bindingName: "PROVISIONER_REPLAY", bindingKind: "durable_object",
        desiredValueSha256: "b".repeat(64)
      }]
    })).resolves.toEqual({ ok: false, code: "invalid_input" });
  });

  it("allows retry after definitive failure but enforces the maximum attempt count", async () => {
    const source = await createProvisioningSource();
    const operationId = id();
    const bindingName = "VIRAN_DP_RETRYABLE_SECRET";
    const start = Date.now();
    const created = await createDataPlaneProvisioningJournal({ DB: db }, {
      operationId, sourceInstanceId: source.sourceInstanceId,
      workerId: source.workerId, nowMs: start,
      steps: [{ bindingName, bindingKind: "secret_text" }]
    });
    expect(created.ok).toBe(true);

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const claimed = await claimDataPlaneProvisioningStep({ DB: db }, {
        operationId, bindingName, nowMs: start + attempt * 10
      });
      expect(claimed.ok).toBe(true);
      const failed = await recordDataPlaneProvisioningOutcome({ DB: db }, {
        operationId, bindingName, outcome: "failed",
        resultCode: "provider_rejected", nowMs: start + attempt * 10 + 1
      });
      expect(failed.ok).toBe(true);
    }

    const exhausted = await claimDataPlaneProvisioningStep({ DB: db }, {
      operationId, bindingName, nowMs: start + 200
    });
    expect(exhausted).toEqual({ ok: false, code: "step_not_claimable" });
  });
});
