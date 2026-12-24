import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.PRODUCTION_MIGRATION_DB;
const NOW = 1_800_000_000_000;

function id(): string {
  return crypto.randomUUID();
}

async function makeFixture() {
  const accountId = id();
  const workerId = id();

  await db.prepare(`
    INSERT INTO cloudflare_accounts (
      id, label, cloudflare_account_id, status,
      api_token_ciphertext, token_key_version, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', 'test-ciphertext-only', 1, ?, ?)
  `).bind(
    accountId,
    `registry-test-${accountId}`,
    crypto.randomUUID().replace(/-/g, ""),
    NOW,
    NOW
  ).run();

  await db.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status,
      protocol_capabilities_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', '{}', ?, ?)
  `).bind(workerId, accountId, `worker-${workerId}`, NOW, NOW).run();

  return { accountId, workerId };
}

async function addSource(
  accountId: string,
  workerId: string,
  sourceInstanceId = id()
): Promise<string> {
  await db.prepare(`
    INSERT INTO data_plane_source_instances (
      source_instance_id, account_id, worker_id, status, created_at, updated_at
    ) VALUES (?, ?, ?, 'provisioning', ?, ?)
  `).bind(sourceInstanceId, accountId, workerId, NOW, NOW).run();
  return sourceInstanceId;
}

async function addPendingKey(
  sourceInstanceId: string,
  keyVersion = 1,
  purpose: "enrollment" | "rotation" = "enrollment"
) {
  const keyId = id();
  const challengeId = id();
  const issuedAt = NOW + 10;
  const expiresAt = NOW + 10_000;

  // A key and its initial challenge are one logical provisioning operation.
  // D1 batch keeps the key insert from surviving if challenge admission fails.
  await db.batch([
    db.prepare(`
      INSERT INTO data_plane_signing_keys (
        key_id, source_instance_id, key_version, algorithm,
        public_key_raw, status, created_at
      ) VALUES (?, ?, ?, 'Ed25519', ?, 'pending', ?)
    `).bind(
      keyId,
      sourceInstanceId,
      keyVersion,
      new Uint8Array(32).fill(keyVersion),
      NOW
    ),
    db.prepare(`
      INSERT INTO data_plane_key_challenges (
        challenge_id, source_instance_id, key_id, key_version, purpose,
        nonce_hash, contract_version, issued_at, expires_at, result
      ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'pending')
    `).bind(
      challengeId,
      sourceInstanceId,
      keyId,
      keyVersion,
      purpose,
      "a".repeat(64),
      issuedAt,
      expiresAt
    )
  ]);

  return { keyId, challengeId, keyVersion, issuedAt, expiresAt };
}

async function verifyChallenge(challengeId: string, consumedAt = NOW + 100) {
  await db.prepare(`
    UPDATE data_plane_key_challenges
       SET result = 'verified', consumed_at = ?
     WHERE challenge_id = ?
  `).bind(consumedAt, challengeId).run();
}

async function activateKey(keyId: string, activatedAt = NOW + 200) {
  await db.prepare(`
    UPDATE data_plane_signing_keys
       SET status = 'active', activated_at = ?
     WHERE key_id = ?
  `).bind(activatedAt, keyId).run();
}

async function activateSource(sourceInstanceId: string, activatedAt = NOW + 300) {
  await db.prepare(`
    UPDATE data_plane_source_instances
       SET status = 'active', activated_at = ?, updated_at = ?
     WHERE source_instance_id = ?
  `).bind(activatedAt, activatedAt, sourceInstanceId).run();
}

describe("D1 Data Plane Source and Ed25519 public-key registry", () => {
  it("installs metadata-only registry tables and does not add private-key columns", async () => {
    for (const table of [
      "data_plane_source_instances",
      "data_plane_signing_keys",
      "data_plane_key_challenges",
      "data_plane_source_events"
    ]) {
      const row = await db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
      ).bind(table).first<{ name: string }>();
      expect(row?.name).toBe(table);
    }

    const columns = await db.prepare(
      "PRAGMA table_info(data_plane_signing_keys)"
    ).all<{ name: string }>();
    const names = new Set(columns.results.map((row) => row.name));
    expect(names.has("public_key_raw")).toBe(true);
    expect(names.has("private_key")).toBe(false);
    expect(names.has("private_key_ciphertext")).toBe(false);
    expect(names.has("secret_value")).toBe(false);
  });

  it("enforces the exact Worker-to-Account relationship", async () => {
    const first = await makeFixture();
    const second = await makeFixture();

    await expect(addSource(second.accountId, first.workerId)).rejects.toThrow();
  });

  it("allows only one operational Source per Worker and permits a new identity after revocation", async () => {
    const fixture = await makeFixture();
    const firstSource = await addSource(fixture.accountId, fixture.workerId);

    await expect(addSource(fixture.accountId, fixture.workerId)).rejects.toThrow();

    await db.prepare(`
      UPDATE data_plane_source_instances
         SET status = 'revoked', revoked_at = ?, updated_at = ?
       WHERE source_instance_id = ?
    `).bind(NOW + 10, NOW + 10, firstSource).run();

    const replacement = await addSource(fixture.accountId, fixture.workerId);
    expect(replacement).not.toBe(firstSource);
  });

  it("keeps Source identity immutable and revoked Source terminal", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);

    await expect(db.prepare(`
      UPDATE data_plane_source_instances
         SET worker_id = ?
       WHERE source_instance_id = ?
    `).bind(id(), source).run()).rejects.toThrow();

    await db.prepare(`
      UPDATE data_plane_source_instances
         SET status = 'revoked', revoked_at = ?, updated_at = ?
       WHERE source_instance_id = ?
    `).bind(NOW + 10, NOW + 10, source).run();

    await expect(db.prepare(`
      UPDATE data_plane_source_instances
         SET status = 'active', activated_at = ?, updated_at = ?
       WHERE source_instance_id = ?
    `).bind(NOW + 20, NOW + 20, source).run()).rejects.toThrow();
  });

  it("requires a 32-byte Ed25519 public key and strictly increasing key versions", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const first = await addPendingKey(source, 1);

    await expect(db.prepare(`
      INSERT INTO data_plane_signing_keys (
        key_id, source_instance_id, key_version, algorithm,
        public_key_raw, status, created_at
      ) VALUES (?, ?, 2, 'Ed25519', ?, 'pending', ?)
    `).bind(id(), source, new Uint8Array(31), NOW).run()).rejects.toThrow();

    await db.prepare(`
      UPDATE data_plane_signing_keys
         SET status = 'revoked', revoked_at = ?
       WHERE key_id = ?
    `).bind(NOW + 10, first.keyId).run();

    await expect(addPendingKey(source, 1)).rejects.toThrow();
    const second = await addPendingKey(source, 2);
    expect(second.keyVersion).toBe(2);
  });

  it("rejects key activation until a matching verified challenge exists", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const key = await addPendingKey(source);

    await expect(activateKey(key.keyId)).rejects.toThrow();

    await verifyChallenge(key.challengeId);
    await activateKey(key.keyId);
    const row = await db.prepare(
      "SELECT status FROM data_plane_signing_keys WHERE key_id=?"
    ).bind(key.keyId).first<{ status: string }>();
    expect(row?.status).toBe("active");
  });

  it("requires an active key before Source activation", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);

    await expect(activateSource(source)).rejects.toThrow();

    const key = await addPendingKey(source);
    await verifyChallenge(key.challengeId);
    await activateKey(key.keyId);
    await activateSource(source);

    const row = await db.prepare(
      "SELECT status FROM data_plane_source_instances WHERE source_instance_id=?"
    ).bind(source).first<{ status: string }>();
    expect(row?.status).toBe("active");
  });

  it("binds enrollment and rotation challenges to the exact Source lifecycle", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);

    await expect(addPendingKey(source, 1, "rotation")).rejects.toThrow();

    const initial = await addPendingKey(source, 1, "enrollment");
    await verifyChallenge(initial.challengeId);
    await activateKey(initial.keyId);
    await activateSource(source);

    await expect(addPendingKey(source, 2, "enrollment")).rejects.toThrow();
    const rotation = await addPendingKey(source, 2, "rotation");
    expect(rotation.keyVersion).toBe(2);
  });

  it("makes challenge consumption one-time and rejects expired verification", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const key = await addPendingKey(source);

    await db.prepare(`
      UPDATE data_plane_key_challenges
         SET result = 'expired', consumed_at = ?
       WHERE challenge_id = ?
    `).bind(key.expiresAt, key.challengeId).run();

    await expect(verifyChallenge(key.challengeId)).rejects.toThrow();
  });

  it("supports rotation without overlapping active keys and preserves the old verify-only key", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const oldKey = await addPendingKey(source, 1, "enrollment");
    await verifyChallenge(oldKey.challengeId);
    await activateKey(oldKey.keyId);
    await activateSource(source);

    const newKey = await addPendingKey(source, 2, "rotation");
    await verifyChallenge(newKey.challengeId);

    await db.prepare(`
      UPDATE data_plane_signing_keys
         SET status = 'verify_only', verify_until = ?
       WHERE key_id = ?
    `).bind(NOW + 20_000, oldKey.keyId).run();

    await activateKey(newKey.keyId, NOW + 400);

    const rows = await db.prepare(`
      SELECT key_version, status FROM data_plane_signing_keys
       WHERE source_instance_id = ? ORDER BY key_version
    `).bind(source).all<{ key_version: number; status: string }>();

    expect(rows.results).toEqual([
      { key_version: 1, status: "verify_only" },
      { key_version: 2, status: "active" }
    ]);
  });

  it("makes key revocation terminal and requires all keys revoked before Source revocation", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const key = await addPendingKey(source);
    await verifyChallenge(key.challengeId);
    await activateKey(key.keyId);
    await activateSource(source);

    await expect(db.prepare(`
      UPDATE data_plane_source_instances
         SET status = 'revoked', revoked_at = ?, updated_at = ?
       WHERE source_instance_id = ?
    `).bind(NOW + 500, NOW + 500, source).run()).rejects.toThrow();

    await db.prepare(`
      UPDATE data_plane_signing_keys
         SET status = 'revoked', revoked_at = ?
       WHERE key_id = ?
    `).bind(NOW + 500, key.keyId).run();

    await db.prepare(`
      UPDATE data_plane_source_instances
         SET status = 'revoked', revoked_at = ?, updated_at = ?
       WHERE source_instance_id = ?
    `).bind(NOW + 600, NOW + 600, source).run();

    await expect(db.prepare(`
      UPDATE data_plane_signing_keys
         SET status = 'active', revoked_at = NULL
       WHERE key_id = ?
    `).bind(key.keyId).run()).rejects.toThrow();
  });

  it("rejects events that attach a key to another Source and keeps event history append-only", async () => {
    const first = await makeFixture();
    const second = await makeFixture();
    const sourceA = await addSource(first.accountId, first.workerId);
    const sourceB = await addSource(second.accountId, second.workerId);
    const key = await addPendingKey(sourceA);

    const eventId = id();
    await expect(db.prepare(`
      INSERT INTO data_plane_source_events (
        event_id, event_dedupe_key, source_instance_id, key_id,
        event_type, actor_type, operation_id, occurred_at
      ) VALUES (?, ?, ?, ?, 'key_registered', 'system', ?, ?)
    `).bind(id(), `dedupe-${eventId}-foreign`, sourceB, key.keyId, eventId, NOW).run())
      .rejects.toThrow();

    await db.prepare(`
      INSERT INTO data_plane_source_events (
        event_id, event_dedupe_key, source_instance_id,
        event_type, actor_type, operation_id, occurred_at, safe_metadata_json
      ) VALUES (?, ?, ?, 'source_created', 'system', ?, ?, '{}')
    `).bind(eventId, `dedupe-${eventId}`, sourceA, eventId, NOW).run();

    await expect(db.prepare(`
      UPDATE data_plane_source_events SET reason_code = 'rewritten'
       WHERE event_id = ?
    `).bind(eventId).run()).rejects.toThrow();

    await expect(db.prepare(
      "DELETE FROM data_plane_source_events WHERE event_id=?"
    ).bind(eventId).run()).rejects.toThrow();
  });

  it("does not allow more than one active signing key for a Source", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const first = await addPendingKey(source, 1, "enrollment");
    await verifyChallenge(first.challengeId);
    await activateKey(first.keyId);
    await activateSource(source);

    const second = await addPendingKey(source, 2, "rotation");
    await verifyChallenge(second.challengeId);

    await expect(activateKey(second.keyId, NOW + 400)).rejects.toThrow();
  });
  it("allows only one pending signing key per Source and releases the slot after revocation", async () => {
    const fixture = await makeFixture();
    const source = await addSource(fixture.accountId, fixture.workerId);
    const first = await addPendingKey(source, 1);

    await expect(addPendingKey(source, 2)).rejects.toThrow();
    const before = await db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM data_plane_signing_keys WHERE source_instance_id = ?) AS key_count,
        (SELECT COUNT(*) FROM data_plane_key_challenges WHERE source_instance_id = ?) AS challenge_count
    `).bind(source, source).first<{ key_count: number; challenge_count: number }>();
    expect(before).toEqual({ key_count: 1, challenge_count: 1 });

    await db.batch([
      db.prepare(`
        UPDATE data_plane_key_challenges
           SET result = 'rejected', consumed_at = ?
         WHERE challenge_id = ? AND result = 'pending'
      `).bind(NOW + 20, first.challengeId),
      db.prepare(`
        UPDATE data_plane_signing_keys
           SET status = 'revoked', revoked_at = ?
         WHERE key_id = ? AND status = 'pending'
      `).bind(NOW + 20, first.keyId)
    ]);

    const replacement = await addPendingKey(source, 2);
    expect(replacement.keyVersion).toBe(2);
  });

  it("rejects direct insertion of already-active Source, Key, or verified Challenge rows", async () => {
    const fixture = await makeFixture();
    const source = id();

    await expect(db.prepare(`
      INSERT INTO data_plane_source_instances (
        source_instance_id, account_id, worker_id, status,
        created_at, activated_at, updated_at
      ) VALUES (?, ?, ?, 'active', ?, ?, ?)
    `).bind(source, fixture.accountId, fixture.workerId, NOW, NOW + 1, NOW + 1).run())
      .rejects.toThrow();

    const pendingSource = await addSource(fixture.accountId, fixture.workerId);
    await expect(db.prepare(`
      INSERT INTO data_plane_signing_keys (
        key_id, source_instance_id, key_version, algorithm,
        public_key_raw, status, created_at, activated_at
      ) VALUES (?, ?, 1, 'Ed25519', ?, 'active', ?, ?)
    `).bind(id(), pendingSource, new Uint8Array(32), NOW, NOW + 1).run())
      .rejects.toThrow();

    const pending = await addPendingKey(pendingSource);
    await expect(db.prepare(`
      INSERT INTO data_plane_key_challenges (
        challenge_id, source_instance_id, key_id, key_version, purpose,
        nonce_hash, contract_version, issued_at, expires_at,
        consumed_at, result
      ) VALUES (?, ?, ?, 1, 'enrollment', ?, 1, ?, ?, ?, 'verified')
    `).bind(
      id(), pendingSource, pending.keyId, "b".repeat(64),
      NOW + 10, NOW + 100, NOW + 20
    ).run()).rejects.toThrow();
  });

});
