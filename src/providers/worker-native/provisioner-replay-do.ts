import { DurableObject } from "cloudflare:workers";
import type { DataPlaneProvisionerReplayStore } from "../../services/data-plane-provisioner-request-auth";

interface ProvisionerReplayEnv {}

type ReplayClaim = {
  provisionerId: string;
  audienceWorkerId: string;
  keyId: string;
  nonce: string;
  expiresAtMs: number;
  nowMs: number;
};

const MAX_REPLAY_RETENTION_MS = 240_000;

function isId(value: unknown): value is string {
  return typeof value === "string" &&
    value.length >= 16 &&
    value.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(value);
}

function isCanonicalNonce(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=");
    if (binary.length !== 32) return false;
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "") === value;
  } catch {
    return false;
  }
}

function validClaim(input: ReplayClaim): boolean {
  if (!input || !isId(input.provisionerId) || !isId(input.audienceWorkerId) ||
      !isId(input.keyId) || !isCanonicalNonce(input.nonce) ||
      !Number.isSafeInteger(input.nowMs) || input.nowMs <= 0 ||
      !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= input.nowMs) {
    return false;
  }
  const retention = input.expiresAtMs - input.nowMs;
  return Number.isSafeInteger(retention) && retention <= MAX_REPLAY_RETENTION_MS;
}

/**
 * Durable, cross-isolate replay protection for signed Provisioner requests.
 * A single DO instance owns one replay namespace; claims are scoped by the
 * complete Provisioner/Worker/key/nonce tuple and committed atomically.
 */
export class ProvisionerReplayDO extends DurableObject<ProvisionerReplayEnv>
  implements DataPlaneProvisionerReplayStore {
  constructor(ctx: DurableObjectState, env: ProvisionerReplayEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS provisioner_replay_claims (
          provisioner_id TEXT NOT NULL,
          audience_worker_id TEXT NOT NULL,
          key_id TEXT NOT NULL,
          nonce TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL CHECK (expires_at_ms > 0),
          created_at_ms INTEGER NOT NULL CHECK (created_at_ms > 0),
          PRIMARY KEY (provisioner_id, audience_worker_id, key_id, nonce)
        ) WITHOUT ROWID
      `);
      ctx.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_provisioner_replay_expiry ON provisioner_replay_claims(expires_at_ms)"
      );
    });
  }

  async consume(input: ReplayClaim): Promise<boolean> {
    if (!validClaim(input)) return false;

    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      // Expired claims no longer protect an admissible request and may be pruned.
      sql.exec(
        "DELETE FROM provisioner_replay_claims WHERE expires_at_ms <= ?",
        input.nowMs
      );
      const inserted = sql.exec(
        `INSERT OR IGNORE INTO provisioner_replay_claims
          (provisioner_id, audience_worker_id, key_id, nonce, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING nonce`,
        input.provisionerId,
        input.audienceWorkerId,
        input.keyId,
        input.nonce,
        input.expiresAtMs,
        input.nowMs
      ).toArray();
      return inserted.length === 1;
    });
  }
}
