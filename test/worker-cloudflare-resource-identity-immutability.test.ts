import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const NOW = 1_800_000_500_000;

describe("Cloudflare Worker resource identity immutability", () => {
  it("allows initial resource identity assignment but rejects replacement or clearing", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const accountId = "worker-resource-identity-account-" + suffix;
    const workerId = "worker-resource-identity-" + suffix;
    const remoteWorkerId = "cloudflare-worker-" + suffix;

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(accountId, "worker-resource-identity-label", "worker-resource-identity-cf-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(workerId, accountId, "worker-resource-identity-name-" + suffix, NOW, NOW)
    ]);

    const initial = await db.prepare(`
      SELECT cloudflare_worker_id AS cloudflareWorkerId
        FROM workers
       WHERE id = ?
    `).bind(workerId).first<{ cloudflareWorkerId: string | null }>();
    expect(initial?.cloudflareWorkerId).toBeNull();

    await db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ? AND cloudflare_worker_id IS NULL
    `).bind(remoteWorkerId, NOW + 1, workerId).run();

    await expect(db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ?
    `).bind("forged-cloudflare-worker-" + suffix, NOW + 2, workerId).run())
      .rejects.toThrow();

    await expect(db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = NULL, updated_at = ?
       WHERE id = ?
    `).bind(NOW + 3, workerId).run())
      .rejects.toThrow();

    const persisted = await db.prepare(`
      SELECT cloudflare_worker_id AS cloudflareWorkerId,
             updated_at AS updatedAt
        FROM workers
       WHERE id = ?
    `).bind(workerId).first<{
      cloudflareWorkerId: string | null;
      updatedAt: number;
    }>();

    expect(persisted).toEqual({
      cloudflareWorkerId: remoteWorkerId,
      updatedAt: NOW + 1
    });
  });

  it("allows an idempotent write of the already-persisted Cloudflare Worker identity", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const accountId = "worker-identity-idempotency-account-" + suffix;
    const workerId = "worker-identity-idempotency-worker-" + suffix;
    const remoteWorkerId = "cloudflare-worker-idempotency-" + suffix;

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(accountId, "worker-identity-idempotency-label", "worker-identity-idempotency-cf-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(workerId, accountId, "worker-identity-idempotency-name-" + suffix, NOW, NOW)
    ]);

    await db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ? AND cloudflare_worker_id IS NULL
    `).bind(remoteWorkerId, NOW + 1, workerId).run();

    await expect(db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ?
    `).bind(remoteWorkerId, NOW + 2, workerId).run()).resolves.toBeDefined();

    const persisted = await db.prepare(`
      SELECT cloudflare_worker_id AS cloudflareWorkerId,
             updated_at AS updatedAt
        FROM workers
       WHERE id = ?
    `).bind(workerId).first<{
      cloudflareWorkerId: string | null;
      updatedAt: number;
    }>();

    expect(persisted).toEqual({
      cloudflareWorkerId: remoteWorkerId,
      updatedAt: NOW + 2
    });
  });

  it("enforces Cloudflare Worker identity uniqueness within an account only", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const suffix = crypto.randomUUID();
    const firstAccountId = "worker-identity-scope-account-a-" + suffix;
    const secondAccountId = "worker-identity-scope-account-b-" + suffix;
    const firstWorkerId = "worker-identity-scope-worker-a-" + suffix;
    const duplicateWorkerId = "worker-identity-scope-worker-b-" + suffix;
    const otherAccountWorkerId = "worker-identity-scope-worker-c-" + suffix;
    const remoteWorkerId = "cloudflare-worker-account-scoped-" + suffix;

    await db.batch([
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(firstAccountId, "worker-identity-scope-label-a", "worker-identity-scope-cf-a-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO cloudflare_accounts (
          id, label, cloudflare_account_id, status, api_token_ciphertext,
          token_key_version, created_at, updated_at
        ) VALUES (?, ?, ?, 'active', 'test-ciphertext', 1, ?, ?)
      `).bind(secondAccountId, "worker-identity-scope-label-b", "worker-identity-scope-cf-b-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(firstWorkerId, firstAccountId, "worker-identity-scope-name-a-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(duplicateWorkerId, firstAccountId, "worker-identity-scope-name-b-" + suffix, NOW, NOW),
      db.prepare(`
        INSERT INTO workers (
          id, account_id, worker_name, service_url, status,
          protocol_capabilities_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'https://edge.example.test', 'provisioning', '{}', ?, ?)
      `).bind(otherAccountWorkerId, secondAccountId, "worker-identity-scope-name-c-" + suffix, NOW, NOW)
    ]);

    await db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ? AND cloudflare_worker_id IS NULL
    `).bind(remoteWorkerId, NOW + 1, firstWorkerId).run();

    await expect(db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ?
    `).bind(remoteWorkerId, NOW + 2, duplicateWorkerId).run()).rejects.toThrow();

    await db.prepare(`
      UPDATE workers
         SET cloudflare_worker_id = ?, updated_at = ?
       WHERE id = ? AND cloudflare_worker_id IS NULL
    `).bind(remoteWorkerId, NOW + 3, otherAccountWorkerId).run();

    const rows = await db.prepare(`
      SELECT id, cloudflare_worker_id AS cloudflareWorkerId,
             updated_at AS updatedAt
        FROM workers
       WHERE id IN (?, ?, ?)
       ORDER BY id
    `).bind(firstWorkerId, duplicateWorkerId, otherAccountWorkerId).all<{
      id: string;
      cloudflareWorkerId: string | null;
      updatedAt: number;
    }>();

    const byId = new Map((rows.results ?? []).map((row) => [row.id, row]));
    expect(byId.get(firstWorkerId)).toEqual({
      id: firstWorkerId,
      cloudflareWorkerId: remoteWorkerId,
      updatedAt: NOW + 1
    });
    expect(byId.get(duplicateWorkerId)).toEqual({
      id: duplicateWorkerId,
      cloudflareWorkerId: null,
      updatedAt: NOW
    });
    expect(byId.get(otherAccountWorkerId)).toEqual({
      id: otherAccountWorkerId,
      cloudflareWorkerId: remoteWorkerId,
      updatedAt: NOW + 3
    });
  });
});
