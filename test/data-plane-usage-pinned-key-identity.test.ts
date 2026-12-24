import { describe, expect, it, vi } from "vitest";
import { resolveDataPlaneUsagePinnedKey } from "../src/services/data-plane-usage-pinned-key";

const input = {
  leaseId: "lease-00000001",
  sourceInstanceId: "source-00000001",
  receivedAt: 2_100
};

function row(overrides: Record<string, unknown> = {}) {
  return {
    lease_id: input.leaseId,
    source_instance_id: input.sourceInstanceId,
    report_source_instance_id: input.sourceInstanceId,
    key_id: "key-000000001",
    key_version: 3,
    public_key_raw: new Uint8Array(32).fill(7).buffer,
    algorithm: "Ed25519",
    source_status: "active",
    key_status: "active",
    verify_until: null,
    reporting_mode: "data_plane_stream",
    ...overrides
  };
}

function database(result: Record<string, unknown>) {
  const first = vi.fn(async () => result);
  const bind = vi.fn(() => ({ first }));
  const prepare = vi.fn(() => ({ bind }));
  return { database: { prepare } as unknown as D1Database, prepare, bind };
}

describe("pinned Usage key identity binding", () => {
  it.each([
    ["Lease row identity mismatch", row({ lease_id: "lease-00000002" })],
    ["Lease report Source mismatch", row({ report_source_instance_id: "source-00000002" })],
    ["pinned Source mismatch", row({ source_instance_id: "source-00000002" })]
  ])("rejects %s even when the remaining registry fields are valid", async (_label, result) => {
    const mock = database(result);
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toEqual({ status: "untrusted" });
  });

  it("binds the lookup to both caller Lease and Source identifiers", async () => {
    const mock = database(row());
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, input))
      .resolves.toMatchObject({ status: "resolved" });
    expect(mock.prepare).toHaveBeenCalledOnce();
    expect(mock.bind).toHaveBeenCalledWith(input.leaseId, input.sourceInstanceId);
  });
});
