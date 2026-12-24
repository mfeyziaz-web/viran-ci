import type { DataPlaneUsageSignatureContext } from "./data-plane-usage-ed25519-signature";

export interface PinnedUsageKeyResolution {
  publicKeyRaw: Uint8Array;
  context: DataPlaneUsageSignatureContext;
}

export type PinnedUsageKeyResolutionResult =
  | { status: "resolved"; resolution: PinnedUsageKeyResolution }
  | { status: "not_found" }
  | { status: "untrusted" }
  | { status: "unavailable" }
  | { status: "invalid_input" };

type PinnedUsageKeyRow = {
  lease_id: string;
  source_instance_id: string;
  key_id: string;
  key_version: number;
  public_key_raw: ArrayBuffer;
  algorithm: string;
  source_status: string;
  key_status: string;
  verify_until: number | null;
  report_source_instance_id: string;
  reporting_mode: string;
};

/**
 * Resolve the only key permitted to authenticate a Usage report: the immutable
 * key pinned to that report's Lease. Never accept a caller-selected key ID.
 *
 * This is an authentication-only lookup. Lease reporting eligibility remains
 * the responsibility of Usage ingestion and authoritative D1 constraints.
 */
export async function resolveDataPlaneUsagePinnedKey(
  database: D1Database,
  input: {
    leaseId: string;
    sourceInstanceId: string;
    receivedAt: number;
  }
): Promise<PinnedUsageKeyResolutionResult> {
  if (!database || typeof input.leaseId !== "string" ||
      input.leaseId.length === 0 || input.leaseId.length > 128 ||
      typeof input.sourceInstanceId !== "string" ||
      input.sourceInstanceId.length === 0 || input.sourceInstanceId.length > 128 ||
      !Number.isSafeInteger(input.receivedAt) || input.receivedAt <= 0) {
    return { status: "invalid_input" };
  }

  let row: PinnedUsageKeyRow | null;
  try {
    row = await database.prepare(`
      SELECT
        l.id AS lease_id,
        l.source_instance_id AS report_source_instance_id,
        l.reporting_mode,
        p.source_instance_id,
        p.key_id,
        p.key_version,
        k.public_key_raw,
        k.algorithm,
        k.status AS key_status,
        k.verify_until,
        s.status AS source_status
      FROM quota_leases l
      JOIN data_plane_lease_signing_key_pins p ON p.lease_id = l.id
      JOIN data_plane_source_instances s ON s.source_instance_id = p.source_instance_id
      JOIN data_plane_signing_keys k
        ON k.key_id = p.key_id
       AND k.source_instance_id = p.source_instance_id
       AND k.key_version = p.key_version
      WHERE l.id = ?
        AND l.source_instance_id = ?
      LIMIT 1
    `).bind(input.leaseId, input.sourceInstanceId).first<PinnedUsageKeyRow>();
  } catch {
    return { status: "unavailable" };
  }

  if (!row) return { status: "not_found" };

  if (row.lease_id !== input.leaseId ||
      row.report_source_instance_id !== input.sourceInstanceId ||
      row.source_instance_id !== input.sourceInstanceId ||
      typeof row.key_id !== "string" || row.key_id.length === 0 || row.key_id.length > 128 ||
      !Number.isSafeInteger(row.key_version) || row.key_version <= 0 ||
      row.reporting_mode !== "data_plane_stream" ||
      row.source_status !== "active" ||
      row.algorithm !== "Ed25519" ||
      !(row.public_key_raw instanceof ArrayBuffer) ||
      row.public_key_raw.byteLength !== 32) {
    return { status: "untrusted" };
  }

  const keyIsUsable = (row.key_status === "active" && row.verify_until === null) ||
    (row.key_status === "verify_only" &&
      typeof row.verify_until === "number" &&
      Number.isSafeInteger(row.verify_until) &&
      row.verify_until > 0 &&
      input.receivedAt <= row.verify_until);
  if (!keyIsUsable) return { status: "untrusted" };

  return {
    status: "resolved",
    resolution: {
      publicKeyRaw: new Uint8Array(row.public_key_raw.slice(0)),
      context: {
        sourceInstanceId: row.source_instance_id,
        keyId: row.key_id,
        keyVersion: row.key_version,
        leaseId: row.lease_id
      }
    }
  };
}
