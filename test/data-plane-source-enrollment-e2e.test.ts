import { env } from "cloudflare:workers";
import worker from "../src/index";
import { describe, expect, it } from "vitest";
import type { ProvisionerReplayDO } from "../src/providers/worker-native/provisioner-replay-do";
import { dataPlaneSigningKeyBindingName } from "../src/services/cloudflare-worker-data-plane-signing-key-api";
import {
  beginDataPlaneSourceEnrollment,
  completeDataPlaneKeyChallenge
} from "../src/services/data-plane-source-lifecycle";
import {
  sha256HexBytes,
  signDataPlaneProvisionerRequest
} from "../src/services/data-plane-provisioner-request-auth";

type TestEnv = {
  PRODUCTION_MIGRATION_DB: D1Database;
  PROVISIONER_REPLAY: DurableObjectNamespace<ProvisionerReplayDO>;
};
const testEnv = env as typeof env & TestEnv;
const db = testEnv.PRODUCTION_MIGRATION_DB;

function id(): string {
  return crypto.randomUUID();
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

async function makeKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicRaw: Uint8Array;
}> {
  const generated = await crypto.subtle.generateKey(
    { name: "Ed25519" }, true, ["sign", "verify"]
  ) as CryptoKeyPair;
  const privatePkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey);
  return {
    privateKey: await crypto.subtle.importKey(
      "pkcs8", privatePkcs8, { name: "Ed25519" }, false, ["sign"]
    ),
    publicRaw: new Uint8Array(await crypto.subtle.exportKey("raw", generated.publicKey))
  };
}

describe("VIRAN end-to-end Data Plane Source enrollment", () => {
  it("issues a D1 challenge, obtains a Worker signature through fetch, and activates the Source", async () => {
    const nowMs = Date.now();
    const accountId = id();
    const workerId = id();
    const sourceInstanceId = id();
    const workerSigningKeyId = id();
    const challengeId = id();
    const provisionerId = id();
    const provisionerKeyId = id();
    const audienceWorkerId = id();
    const operationId = id();

    await db.prepare(`
      INSERT INTO cloudflare_accounts (
        id, label, cloudflare_account_id, status,
        api_token_ciphertext, token_key_version, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', 'test-ciphertext-only', 1, ?, ?)
    `).bind(accountId, `e2e-enrollment-${accountId}`, id(), nowMs, nowMs).run();
    await db.prepare(`
      INSERT INTO workers (
        id, account_id, worker_name, status,
        protocol_capabilities_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'active', '{}', ?, ?)
    `).bind(workerId, accountId, `worker-${workerId}`, nowMs, nowMs).run();

    const provisioner = await makeKeyPair();
    const workerSigning = await makeKeyPair();
    const issued = await beginDataPlaneSourceEnrollment({ DB: db }, {
      accountId,
      workerId,
      sourceInstanceId,
      keyId: workerSigningKeyId,
      challengeId,
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))),
      publicKeyRaw: workerSigning.publicRaw,
      operationId,
      nowMs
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
    const body = JSON.stringify(challenge);
    const pathAndQuery = "/internal/data-plane/key-challenge";
    const signedRequest = await signDataPlaneProvisionerRequest(provisioner.privateKey, {
      provisionerId,
      audienceWorkerId,
      method: "POST",
      pathAndQuery,
      bodySha256: await sha256HexBytes(new TextEncoder().encode(body))
    }, {
      keyId: provisionerKeyId,
      timestampMs: nowMs,
      nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
    });
    expect(signedRequest.ok).toBe(true);
    if (!signedRequest.ok) return;

    const bindingName = await dataPlaneSigningKeyBindingName(workerSigningKeyId);
    const response = await worker.fetch(
      new Request(`https://viran.test${pathAndQuery}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-viran-provisioner-id": provisionerId,
          "x-viran-audience-worker-id": audienceWorkerId,
          "x-viran-key-id": provisionerKeyId,
          "x-viran-timestamp-ms": String(signedRequest.auth.timestampMs),
          "x-viran-nonce": signedRequest.auth.nonce,
          "x-viran-signature": signedRequest.auth.signature
        },
        body
      }),
      {
        VIRAN_DP_PROVISIONER_CHALLENGE_ENABLED: "true",
        VIRAN_DP_PROVISIONER_ID: provisionerId,
        VIRAN_DP_PROVISIONER_KEY_ID: provisionerKeyId,
        VIRAN_DP_PROVISIONER_PUBLIC_KEY: toBase64Url(provisioner.publicRaw),
        VIRAN_DP_AUDIENCE_WORKER_ID: audienceWorkerId,
        VIRAN_DP_SOURCE_INSTANCE_ID: sourceInstanceId,
        VIRAN_DP_WORKER_SIGNING_KEY_ID: workerSigningKeyId,
        VIRAN_DP_WORKER_SIGNING_KEY_VERSION: String(issued.keyVersion),
        PROVISIONER_REPLAY: testEnv.PROVISIONER_REPLAY,
        [bindingName]: workerSigning.privateKey
      }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const payload = await response.json() as { signature: string };
    expect(Object.keys(payload)).toEqual(["signature"]);

    const completed = await completeDataPlaneKeyChallenge({ DB: db }, {
      challengeId: issued.challengeId,
      nonce: issued.nonce,
      signature: payload.signature,
      operationId: id(),
      nowMs: Date.now()
    });
    expect(completed).toEqual({ status: "activated" });

    const source = await db.prepare(
      "SELECT status FROM data_plane_source_instances WHERE source_instance_id = ?"
    ).bind(sourceInstanceId).first<{ status: string }>();
    const key = await db.prepare(
      "SELECT status FROM data_plane_signing_keys WHERE key_id = ? AND source_instance_id = ?"
    ).bind(workerSigningKeyId, sourceInstanceId).first<{ status: string }>();
    const challengeRow = await db.prepare(
      "SELECT result FROM data_plane_key_challenges WHERE challenge_id = ?"
    ).bind(challengeId).first<{ result: string }>();

    expect(source?.status).toBe("active");
    expect(key?.status).toBe("active");
    expect(challengeRow?.result).toBe("verified");
  });
});
