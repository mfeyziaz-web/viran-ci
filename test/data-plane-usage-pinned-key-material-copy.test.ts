import { describe, expect, it, vi } from "vitest";
import { resolveDataPlaneUsagePinnedKey } from "../src/services/data-plane-usage-pinned-key";

describe("pinned Usage key material isolation", () => {
  it("returns a defensive copy of the stored public key bytes", async () => {
    const storedKeyBytes = new Uint8Array(32).fill(7);
    const first = vi.fn(async () => ({
      lease_id: "lease-00000001",
      source_instance_id: "source-00000001",
      report_source_instance_id: "source-00000001",
      key_id: "key-000000001",
      key_version: 3,
      public_key_raw: storedKeyBytes.buffer,
      algorithm: "Ed25519",
      source_status: "active",
      key_status: "active",
      verify_until: null,
      reporting_mode: "data_plane_stream"
    }));
    const bind = vi.fn(() => ({ first }));
    const prepare = vi.fn(() => ({ bind }));
    const database = { prepare } as unknown as D1Database;

    const result = await resolveDataPlaneUsagePinnedKey(database, {
      leaseId: "lease-00000001",
      sourceInstanceId: "source-00000001",
      receivedAt: 2_100
    });

    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;

    expect(result.resolution.publicKeyRaw).toEqual(new Uint8Array(32).fill(7));
    expect(result.resolution.publicKeyRaw.buffer).not.toBe(storedKeyBytes.buffer);

    storedKeyBytes.fill(9);
    expect(result.resolution.publicKeyRaw).toEqual(new Uint8Array(32).fill(7));

    result.resolution.publicKeyRaw.fill(4);
    expect(storedKeyBytes).toEqual(new Uint8Array(32).fill(9));
  });
});
