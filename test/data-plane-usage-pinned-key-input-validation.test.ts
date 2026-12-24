import { describe, expect, it, vi } from "vitest";
import { resolveDataPlaneUsagePinnedKey } from "../src/services/data-plane-usage-pinned-key";

const validInput = {
  leaseId: "lease-00000001",
  sourceInstanceId: "source-00000001",
  receivedAt: 2_100
};

function database() {
  const first = vi.fn(async () => null);
  const bind = vi.fn(() => ({ first }));
  const prepare = vi.fn(() => ({ bind }));
  return { database: { prepare } as unknown as D1Database, prepare, bind, first };
}

describe("pinned Usage key resolver input validation", () => {
  it.each([
    ["empty Lease ID", { leaseId: "" }],
    ["non-string Lease ID", { leaseId: 7 }],
    ["null Lease ID", { leaseId: null }],
    ["oversized Lease ID", { leaseId: "l".repeat(129) }],
    ["empty Source ID", { sourceInstanceId: "" }],
    ["non-string Source ID", { sourceInstanceId: 7 }],
    ["null Source ID", { sourceInstanceId: null }],
    ["oversized Source ID", { sourceInstanceId: "s".repeat(129) }]
  ])("rejects %s before querying D1", async (_label, override) => {
    const mock = database();
    await expect(resolveDataPlaneUsagePinnedKey(
      mock.database,
      { ...validInput, ...override } as typeof validInput
    )).resolves.toEqual({ status: "invalid_input" });
    expect(mock.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["zero receivedAt", 0],
    ["negative receivedAt", -1],
    ["fractional receivedAt", 2_100.5],
    ["unsafe receivedAt", Number.MAX_SAFE_INTEGER + 1],
    ["infinite receivedAt", Number.POSITIVE_INFINITY],
    ["string receivedAt", "2100"]
  ])("rejects %s before querying D1", async (_label, receivedAt) => {
    const mock = database();
    await expect(resolveDataPlaneUsagePinnedKey(
      mock.database,
      { ...validInput, receivedAt } as typeof validInput
    )).resolves.toEqual({ status: "invalid_input" });
    expect(mock.prepare).not.toHaveBeenCalled();
  });

  it("rejects a missing database before attempting a query", async () => {
    await expect(resolveDataPlaneUsagePinnedKey(
      null as unknown as D1Database,
      validInput
    )).resolves.toEqual({ status: "invalid_input" });
  });

  it("does not query D1 for malformed context even when other fields are valid", async () => {
    const mock = database();
    await expect(resolveDataPlaneUsagePinnedKey(mock.database, {
      ...validInput,
      receivedAt: Number.NaN
    })).resolves.toEqual({ status: "invalid_input" });
    expect(mock.prepare).not.toHaveBeenCalled();
  });
});
