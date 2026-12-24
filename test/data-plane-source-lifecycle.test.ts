import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  beginDataPlaneKeyRotation,
  beginDataPlaneSourceEnrollment,
  buildDataPlaneKeyChallengeMessage,
  completeDataPlaneKeyChallenge,
  revokeDataPlaneSource
} from "../src/services/data-plane-source-lifecycle";

const db = env.PRODUCTION_MIGRATION_DB;
const NOW = 1_800_000_000_000;

function id(): string {
  return crypto.randomUUID();
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

async function makeFixture() {
  const accountId = id();
  const workerId = id();
  await db.prepare(`
    INSERT INTO cloudflare_accounts (
      id, label, cloudflare_account_id, status,
      api_token_ciphertext, token_key_version, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', 'test-ciphertext-only', 1, ?, ?)
  `).bind(accountId, `lifecycle-test-${accountId}`,
    crypto.randomUUID().replace(/-/g, ""), NOW, NOW).run();
  await db.prepare(`
    INSERT INTO workers (
      id, account_id, worker_name, status,
      protocol_capabilities_json, created_at, updated_at
    ) VALUES (?, ?, ?, 'active', '{}', ?, ?)
  `).bind(workerId, accountId, `worker-${workerId}`, NOW, NOW).run();
  return { accountId, workerId };
}

async function makeKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  return {
    privatePkcs8: new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
    publicRaw: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  };
}

async function signChallenge(
  privatePkcs8: Uint8Array,
  challenge: {
    purpose: "enrollment" | "rotation";
    sourceInstanceId: string;
    keyId: string;
    keyVersion: number;
    expiresAt: number;
    nonce: string;
  }
): Promise<string> {
  const privateKey = await crypto.subtle.importKey(
    "pkcs8", asArrayBuffer(privatePkcs8), { name: "Ed25519" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign(
    { name: "Ed25519" },
    privateKey,
    asArrayBuffer(buildDataPlaneKeyChallengeMessage(challenge))
  );
  return toBase64Url(new Uint8Array(signature));
}

describe("Data Plane Source and signing-key lifecycle service", () => {
  it("atomically enrolls a Source only after a valid one-time Ed25519 challenge", async () => {
    const fixture = await makeFixture();
    const pair = await makeKeyPair();
    const issued = await beginDataPlaneSourceEnrollment({ DB: db }, {
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      accountId: fixture.accountId,
      workerId: fixture.workerId,
      publicKeyRaw: pair.publicRaw,
      operationId: id(),
      nowMs: NOW
    });
    expect(issued.status).toBe("challenge_issued");
    if (issued.status !== "challenge_issued") return;

    const challenge = {
      purpose: "enrollment" as const,
      sourceInstanceId: issued.sourceInstanceId,
      keyId: issued.keyId,
      keyVersion: issued.keyVersion,
      expiresAt: issued.expiresAt,
      nonce: issued.nonce
    };
    const signature = await signChallenge(pair.privatePkcs8, challenge);
    const result = await completeDataPlaneKeyChallenge({ DB: db }, {
      challengeId: issued.challengeId,
      nonce: issued.nonce,
      signature,
      operationId: id(),
      nowMs: NOW + 1_000
    });
    expect(result).toEqual({ status: "activated" });

    const source = await db.prepare(
      "SELECT status FROM data_plane_source_instances WHERE source_instance_id = ?"
    ).bind(issued.sourceInstanceId).first<{ status: string }>();
    const key = await db.prepare(
      "SELECT status FROM data_plane_signing_keys WHERE key_id = ?"
    ).bind(issued.keyId).first<{ status: string }>();
    const challengeRow = await db.prepare(
      "SELECT result FROM data_plane_key_challenges WHERE challenge_id = ?"
    ).bind(issued.challengeId).first<{ result: string }>();
    expect(source?.status).toBe("active");
    expect(key?.status).toBe("active");
    expect(challengeRow?.result).toBe("verified");

    const replay = await completeDataPlaneKeyChallenge({ DB: db }, {
      challengeId: issued.challengeId,
      nonce: issued.nonce,
      signature,
      operationId: id(),
      nowMs: NOW + 1_001
    });
    expect(replay).toEqual({ status: "rejected", code: "challenge_already_completed" });
  });


  it("replays enrollment issuance and completion only for the exact operation", async () => {
    const fixture = await makeFixture();
    const pair = await makeKeyPair();
    const request = {
      accountId: fixture.accountId,
      workerId: fixture.workerId,
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      publicKeyRaw: pair.publicRaw,
      operationId: id(),
      nowMs: NOW + 5_000
    };

    const issued = await beginDataPlaneSourceEnrollment({ DB: db }, request);
    expect(issued.status).toBe("challenge_issued");
    if (issued.status !== "challenge_issued") return;

    const retried = await beginDataPlaneSourceEnrollment({ DB: db }, {
      ...request,
      nowMs: NOW + 6_000
    });
    expect(retried).toEqual(issued);

    const altered = await beginDataPlaneSourceEnrollment({ DB: db }, {
      ...request,
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      nowMs: NOW + 6_000
    });
    expect(altered).toEqual({ status: "rejected", code: "idempotency_conflict" });

    const signature = await signChallenge(pair.privatePkcs8, {
      purpose: "enrollment",
      sourceInstanceId: issued.sourceInstanceId,
      keyId: issued.keyId,
      keyVersion: issued.keyVersion,
      expiresAt: issued.expiresAt,
      nonce: issued.nonce
    });
    await expect(db.prepare(`
      UPDATE data_plane_key_challenges
         SET result = 'verified', consumed_at = ?
       WHERE challenge_id = ?
    `).bind(NOW + 6_500, issued.challengeId).run()).rejects.toThrow();
    const completion = {
      challengeId: issued.challengeId,
      nonce: issued.nonce,
      signature,
      operationId: id(),
      nowMs: NOW + 7_000
    };
    const concurrentCompletions = await Promise.all([
      completeDataPlaneKeyChallenge({ DB: db }, completion),
      completeDataPlaneKeyChallenge({ DB: db }, {
        ...completion,
        nowMs: NOW + 7_001
      })
    ]);
    expect(concurrentCompletions).toEqual([
      { status: "activated" },
      { status: "activated" }
    ]);

    const completionRetry = await completeDataPlaneKeyChallenge({ DB: db }, {
      ...completion,
      nowMs: NOW + 8_000
    });
    expect(completionRetry).toEqual({ status: "activated" });

    const differentOperation = await completeDataPlaneKeyChallenge({ DB: db }, {
      ...completion,
      operationId: id(),
      nowMs: NOW + 8_000
    });
    expect(differentOperation).toEqual({
      status: "rejected",
      code: "challenge_already_completed"
    });
  });

  it("rejects a substituted nonce or invalid signature without activating the Source", async () => {
    const fixture = await makeFixture();
    const pair = await makeKeyPair();
    const issued = await beginDataPlaneSourceEnrollment({ DB: db }, {
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      accountId: fixture.accountId,
      workerId: fixture.workerId,
      publicKeyRaw: pair.publicRaw,
      operationId: id(),
      nowMs: NOW + 10_000
    });
    expect(issued.status).toBe("challenge_issued");
    if (issued.status !== "challenge_issued") return;

    const signature = await signChallenge(pair.privatePkcs8, {
      purpose: "enrollment",
      sourceInstanceId: issued.sourceInstanceId,
      keyId: issued.keyId,
      keyVersion: issued.keyVersion,
      expiresAt: issued.expiresAt,
      nonce: issued.nonce
    });
    const result = await completeDataPlaneKeyChallenge({ DB: db }, {
      challengeId: issued.challengeId,
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      signature,
      operationId: id(),
      nowMs: NOW + 11_000
    });
    expect(result).toEqual({ status: "rejected", code: "challenge_not_usable" });

    const source = await db.prepare(
      "SELECT status FROM data_plane_source_instances WHERE source_instance_id = ?"
    ).bind(issued.sourceInstanceId).first<{ status: string }>();
    expect(source?.status).toBe("provisioning");
  });

  it("rotates keys atomically and preserves the previous key as verify-only", async () => {
    const fixture = await makeFixture();
    const firstPair = await makeKeyPair();
    const enrollment = await beginDataPlaneSourceEnrollment({ DB: db }, {
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      accountId: fixture.accountId,
      workerId: fixture.workerId,
      publicKeyRaw: firstPair.publicRaw,
      operationId: id(),
      nowMs: NOW + 20_000
    });
    expect(enrollment.status).toBe("challenge_issued");
    if (enrollment.status !== "challenge_issued") return;
    const enrollmentSignature = await signChallenge(firstPair.privatePkcs8, {
      purpose: "enrollment",
      sourceInstanceId: enrollment.sourceInstanceId,
      keyId: enrollment.keyId,
      keyVersion: enrollment.keyVersion,
      expiresAt: enrollment.expiresAt,
      nonce: enrollment.nonce
    });
    await expect(completeDataPlaneKeyChallenge({ DB: db }, {
      challengeId: enrollment.challengeId,
      nonce: enrollment.nonce,
      signature: enrollmentSignature,
      operationId: id(),
      nowMs: NOW + 21_000
    })).resolves.toEqual({ status: "activated" });

    const secondPair = await makeKeyPair();
    const rotationRequest = {
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      sourceInstanceId: enrollment.sourceInstanceId,
      publicKeyRaw: secondPair.publicRaw,
      operationId: id(),
      nowMs: NOW + 22_000
    };
    const rotation = await beginDataPlaneKeyRotation({ DB: db }, rotationRequest);
    expect(rotation.status).toBe("challenge_issued");
    if (rotation.status !== "challenge_issued") return;
    const rotationRetry = await beginDataPlaneKeyRotation({ DB: db }, {
      ...rotationRequest,
      nowMs: NOW + 22_500
    });
    expect(rotationRetry).toEqual(rotation);
    const rotationSignature = await signChallenge(secondPair.privatePkcs8, {
      purpose: "rotation",
      sourceInstanceId: rotation.sourceInstanceId,
      keyId: rotation.keyId,
      keyVersion: rotation.keyVersion,
      expiresAt: rotation.expiresAt,
      nonce: rotation.nonce
    });
    const rotationCompletion = {
      challengeId: rotation.challengeId,
      nonce: rotation.nonce,
      signature: rotationSignature,
      operationId: id(),
      nowMs: NOW + 23_000,
      verifyOldKeyUntil: NOW + 90_000
    };
    await expect(completeDataPlaneKeyChallenge({ DB: db }, rotationCompletion))
      .resolves.toEqual({ status: "rotated" });
    await expect(completeDataPlaneKeyChallenge({ DB: db }, {
      ...rotationCompletion,
      nowMs: NOW + 24_000
    })).resolves.toEqual({ status: "rotated" });

    const keys = await db.prepare(`
      SELECT key_version, status FROM data_plane_signing_keys
       WHERE source_instance_id = ? ORDER BY key_version
    `).bind(enrollment.sourceInstanceId).all<{ key_version: number; status: string }>();
    expect(keys.results).toEqual([
      { key_version: 1, status: "verify_only" },
      { key_version: 2, status: "active" }
    ]);
  });

  it("revokes all keys and the Source in one D1 batch", async () => {
    const fixture = await makeFixture();
    const pair = await makeKeyPair();
    const enrollment = await beginDataPlaneSourceEnrollment({ DB: db }, {
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      accountId: fixture.accountId,
      workerId: fixture.workerId,
      publicKeyRaw: pair.publicRaw,
      operationId: id(),
      nowMs: NOW + 100_000
    });
    expect(enrollment.status).toBe("challenge_issued");
    if (enrollment.status !== "challenge_issued") return;
    const signature = await signChallenge(pair.privatePkcs8, {
      purpose: "enrollment",
      sourceInstanceId: enrollment.sourceInstanceId,
      keyId: enrollment.keyId,
      keyVersion: enrollment.keyVersion,
      expiresAt: enrollment.expiresAt,
      nonce: enrollment.nonce
    });
    await completeDataPlaneKeyChallenge({ DB: db }, {
      challengeId: enrollment.challengeId,
      nonce: enrollment.nonce,
      signature,
      operationId: id(),
      nowMs: NOW + 101_000
    });

    await expect(revokeDataPlaneSource({ DB: db }, {
      sourceInstanceId: enrollment.sourceInstanceId,
      operationId: id(),
      reasonCode: "operator_revocation",
      nowMs: NOW + 102_000
    })).resolves.toEqual({ status: "revoked" });

    const source = await db.prepare(
      "SELECT status FROM data_plane_source_instances WHERE source_instance_id = ?"
    ).bind(enrollment.sourceInstanceId).first<{ status: string }>();
    const key = await db.prepare(
      "SELECT status FROM data_plane_signing_keys WHERE key_id = ?"
    ).bind(enrollment.keyId).first<{ status: string }>();
    expect(source?.status).toBe("revoked");
    expect(key?.status).toBe("revoked");
  });

  it("serializes concurrent completion attempts and records transition events once", async () => {
    const fixture = await makeFixture();
    const pair = await makeKeyPair();
    const issued = await beginDataPlaneSourceEnrollment({ DB: db }, {
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      accountId: fixture.accountId, workerId: fixture.workerId,
      publicKeyRaw: pair.publicRaw, operationId: id(), nowMs: NOW + 200_000
    });
    expect(issued.status).toBe("challenge_issued");
    if (issued.status !== "challenge_issued") return;
    const signature = await signChallenge(pair.privatePkcs8, {
      purpose: "enrollment", sourceInstanceId: issued.sourceInstanceId,
      keyId: issued.keyId, keyVersion: issued.keyVersion,
      expiresAt: issued.expiresAt, nonce: issued.nonce
    });
    const results = await Promise.all([
      completeDataPlaneKeyChallenge({ DB: db }, {
        challengeId: issued.challengeId, nonce: issued.nonce, signature,
        operationId: id(), nowMs: NOW + 201_000
      }),
      completeDataPlaneKeyChallenge({ DB: db }, {
        challengeId: issued.challengeId, nonce: issued.nonce, signature,
        operationId: id(), nowMs: NOW + 201_000
      })
    ]);
    expect(results.filter(result => result.status === "activated")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    const events = await db.prepare(`
      SELECT event_type, COUNT(*) AS count
        FROM data_plane_source_events
       WHERE source_instance_id = ?
         AND event_type IN ('challenge_verified','key_activated','source_activated')
       GROUP BY event_type
    `).bind(issued.sourceInstanceId).all<{ event_type: string; count: number }>();
    expect(events.results.sort((a, b) => a.event_type.localeCompare(b.event_type))).toEqual([
      { event_type: "challenge_verified", count: 1 },
      { event_type: "key_activated", count: 1 },
      { event_type: "source_activated", count: 1 }
    ]);
  });

  it("revokes an abandoned provisioning Source and its pending key/challenge", async () => {
    const fixture = await makeFixture();
    const pair = await makeKeyPair();
    const issued = await beginDataPlaneSourceEnrollment({ DB: db }, {
      sourceInstanceId: id(),
      keyId: id(),
      challengeId: id(),
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      accountId: fixture.accountId, workerId: fixture.workerId,
      publicKeyRaw: pair.publicRaw, operationId: id(), nowMs: NOW + 300_000
    });
    expect(issued.status).toBe("challenge_issued");
    if (issued.status !== "challenge_issued") return;
    await expect(revokeDataPlaneSource({ DB: db }, {
      sourceInstanceId: issued.sourceInstanceId, operationId: id(),
      reasonCode: "abandoned_enrollment", nowMs: NOW + 301_000
    })).resolves.toEqual({ status: "revoked" });
    const state = await db.prepare(`
      SELECT s.status AS source_status, k.status AS key_status, c.result AS challenge_result
        FROM data_plane_source_instances s
        JOIN data_plane_signing_keys k ON k.source_instance_id = s.source_instance_id
        JOIN data_plane_key_challenges c ON c.key_id = k.key_id
       WHERE s.source_instance_id = ?
    `).bind(issued.sourceInstanceId).first<{
      source_status: string; key_status: string; challenge_result: string
    }>();
    expect(state).toEqual({
      source_status: "revoked", key_status: "revoked", challenge_result: "rejected"
    });
  });

});
