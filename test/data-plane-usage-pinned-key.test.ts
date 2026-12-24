import { describe, expect, it, vi } from "vitest";
import { resolveDataPlaneUsagePinnedKey } from "../src/services/data-plane-usage-pinned-key";

function makeDatabase(row: Record<string, unknown> | null) {
  const first = vi.fn(async () => row);
  const bind = vi.fn(() => ({ first }));
  const prepare = vi.fn(() => ({ bind }));
  return {
    database: { prepare } as unknown as D1Database,
    prepare,
    bind,
    first
  };
}

function validRow(overrides: Record<string, unknown> = {}) {
  return {
    lease_id: "lease-00000001",
    source_instance_id: "source-00000001",
    report_source_instance_id: "source-00000001",
    key_id: "key-000000001",
    key_version: 3,
    public_key_raw: new Uint8Array(32).fill(7).buffer,
    algorithm: "Ed25519",
    source_status: "active",
    key_status: "active",
    verify_until: null,
    reporting_mode: "data_plane_stream",
    reporting_state: "pending",
    reservation_state: "held",
    lease_status: "active",
    issued_at: 1_000,
    expires_at: 5_000,
    closed_at: null,
    reporting_cutoff_at: 6_000,
    ...overrides
  };
}

const input = {
  leaseId: "lease-00000001",
  sourceInstanceId: "source-00000001",
  observedAt: 2_000,
  receivedAt: 2_100
};

describe("immutable Lease-pinned Usage key resolver", () => {
  it("returns only the key joined through the immutable Lease pin", async () => {
    const mock = makeDatabase(validRow());
    const result = await resolveDataPlaneUsagePinnedKey(mock.database, input);
    expect(result).toEqual({
      status: "resolved",
      resolution: {
        publicKeyRaw: new Uint8Array(32).fill(7),
        context: {
          sourceInstanceId: "source-00000001",
          keyId: "key-000000001",
          keyVersion: 3,
          leaseId: "lease-00000001"
        }
      }
    });
    expect(mock.prepare).toHaveBeenCalledOnce();
    expect(mock.bind).toHaveBeenCalledWith(input.leaseId, input.sourceInstanceId);
  });

  it("accepts a pinned verify-only key only through its verification deadline", async () => {
    const before = makeDatabase(validRow({
      key_status: "verify_only",
      verify_until: 2_100
    }));
    await expect(resolveDataPlaneUsagePinnedKey(before.database, input))
      .resolves.toMatchObject({ status: "resolved" });

    const after = makeDatabase(validRow({
      key_status: "verify_only",
      verify_until: 2_099
    }));
    await expect(resolveDataPlaneUsagePinnedKey(after.database, input))
      .resolves.toMatchObject({ status: expect.stringMatching(/^(not_found|untrusted)$/) });
  });

  it.each([
    ["missing pin", null],
    ["wrong Source", validRow({ source_instance_id: "other-source-0001" })],
    ["inactive Source", validRow({ source_status: "revoked" })],
    ["revoked key", validRow({ key_status: "revoked" })],
    ["pending key", validRow({ key_status: "pending" })],
    ["unknown algorithm", validRow({ algorithm: "RSA" })],
    ["wrong public key length", validRow({ public_key_raw: new Uint8Array(31).buffer })],
    ["wrong reporting mode", validRow({ reporting_mode: "quota_do_final" })]
  ])("fails closed for %s", async (_label, row) => {
    const mock = makeDatabase(row as Record<string, unknown> | null);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toMatchObject({ status: expect.stringMatching(/^(not_found|untrusted)$/) });
  });

  it.each([
    ["closed reporting state", validRow({ reporting_state: "finalized" })],
    ["released reservation", validRow({ reservation_state: "released" })],
    ["pending Lease status", validRow({ lease_status: "pending" })],
    ["observation before issuance", validRow({ issued_at: 2_001 })],
    ["observation after closure", validRow({ closed_at: 1_999 })],
    ["reporting cutoff passed", validRow({ reporting_cutoff_at: 2_099 })]
  ])("still authenticates the pinned key independently of %s", async (_label, row) => {
    const mock = makeDatabase(row as Record<string, unknown>);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toMatchObject({ status: "resolved" });
  });

  it.each([
    ["missing key ID", validRow({ key_id: "" })],
    ["oversized key ID", validRow({ key_id: "k".repeat(129) })],
    ["zero key version", validRow({ key_version: 0 })],
    ["fractional key version", validRow({ key_version: 1.5 })],
    ["unsafe key version", validRow({ key_version: Number.MAX_SAFE_INTEGER + 1 })],
    ["active key with verification deadline", validRow({ verify_until: 3_000 })],
    ["verify-only key without deadline", validRow({ key_status: "verify_only", verify_until: null })],
    ["verify-only key with invalid deadline", validRow({ key_status: "verify_only", verify_until: Number.NaN })]
  ])("rejects malformed pinned registry metadata: %s", async (_label, row) => {
    const mock = makeDatabase(row as Record<string, unknown>);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toEqual({ status: "untrusted" });
  });

  it.each([
    ["non-string key ID", validRow({ key_id: 7 })],
    ["null key ID", validRow({ key_id: null })],
    ["non-numeric key version", validRow({ key_version: "3" })],
    ["NaN key version", validRow({ key_version: Number.NaN })],
    ["infinite key version", validRow({ key_version: Number.POSITIVE_INFINITY })],
    ["fractional verification deadline", validRow({ key_status: "verify_only", verify_until: 2_100.5 })],
    ["unsafe verification deadline", validRow({ key_status: "verify_only", verify_until: Number.MAX_SAFE_INTEGER + 1 })],
    ["infinite verification deadline", validRow({ key_status: "verify_only", verify_until: Number.POSITIVE_INFINITY })],
    ["string verification deadline", validRow({ key_status: "verify_only", verify_until: "2100" })]
  ])("rejects malformed registry field types and numeric ranges: %s", async (_label, row) => {
    const mock = makeDatabase(row as Record<string, unknown>);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toEqual({ status: "untrusted" });
  });

  it.each([
    ["non-ArrayBuffer public key", validRow({ public_key_raw: new Uint8Array(32) })],
    ["null public key", validRow({ public_key_raw: null })],
    ["string public key", validRow({ public_key_raw: "7".repeat(32) })],
    ["empty public key", validRow({ public_key_raw: new ArrayBuffer(0) })]
  ])("rejects malformed public-key storage: %s", async (_label, row) => {
    const mock = makeDatabase(row as Record<string, unknown>);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toEqual({ status: "untrusted" });
  });

  it.each([
    ["non-string Lease ID", validRow({ lease_id: 7 })],
    ["non-string report Source ID", validRow({ report_source_instance_id: null })],
    ["non-string pinned Source ID", validRow({ source_instance_id: 7 })],
    ["non-string algorithm", validRow({ algorithm: null })],
    ["non-string Source status", validRow({ source_status: 1 })],
    ["non-string key status", validRow({ key_status: null })],
    ["non-string reporting mode", validRow({ reporting_mode: 1 })]
  ])("rejects malformed identity and status fields: %s", async (_label, row) => {
    const mock = makeDatabase(row as Record<string, unknown>);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toEqual({ status: "untrusted" });
  });

  it("fails closed when the registry query fails", async () => {
    const database = {
      prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 unavailable"); } }) })
    } as unknown as D1Database;
    await expect(resolveDataPlaneUsagePinnedKey(database, input)).resolves.toEqual({ status: "unavailable" });
  });

  it("rejects malformed request context before querying D1", async () => {
    const mock = makeDatabase(validRow());
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, {
      ...input, receivedAt: Number.NaN
    })).resolves.toEqual({ status: "invalid_input" });
    expect(mock.prepare).not.toHaveBeenCalled();
  });
});
