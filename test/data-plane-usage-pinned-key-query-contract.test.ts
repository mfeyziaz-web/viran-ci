import { describe, expect, it, vi } from "vitest";
import { resolveDataPlaneUsagePinnedKey } from "../src/services/data-plane-usage-pinned-key";

const input = {
  leaseId: "lease-00000001",
  sourceInstanceId: "source-00000001",
  receivedAt: 2_100
};

function validRow() {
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
    reporting_mode: "data_plane_stream"
  };
}

describe("pinned Usage key lookup query contract", () => {
  it("constrains the lookup by both Lease and Source identity in SQL", async () => {
    const first = vi.fn(async () => validRow());
    const bind = vi.fn(() => ({ first }));
    const prepare = vi.fn((query: string) => ({ bind, query }));
    const database = { prepare } as unknown as D1Database;

    await expect(resolveDataPlaneUsagePinnedKey(database, input))
      .resolves.toMatchObject({ status: "resolved" });

    expect(prepare).toHaveBeenCalledOnce();
    const query = String(prepare.mock.calls[0][0]).replace(/\s+/g, " ");
    expect(query).toMatch(/WHERE l\.id = \?/);
    expect(query).toMatch(/AND l\.source_instance_id = \?/);
    expect(query).toMatch(/JOIN data_plane_lease_signing_key_pins p ON p\.lease_id = l\.id/);
    expect(bind).toHaveBeenCalledWith(input.leaseId, input.sourceInstanceId);
  });

  it("does not accept a caller-selected key ID as a lookup parameter", async () => {
    const first = vi.fn(async () => validRow());
    const bind = vi.fn(() => ({ first }));
    const prepare = vi.fn(() => ({ bind }));
    const database = { prepare } as unknown as D1Database;

    await resolveDataPlaneUsagePinnedKey(database, input);

    expect(bind).toHaveBeenCalledOnce();
    expect(bind).toHaveBeenCalledWith(input.leaseId, input.sourceInstanceId);
    expect(bind).not.toHaveBeenCalledWith(
      input.leaseId,
      input.sourceInstanceId,
      expect.anything()
    );
  });
});
