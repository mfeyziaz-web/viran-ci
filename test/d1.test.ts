import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { readDatabaseHealth } from "../src/platform/d1";

describe("VIRAN D1 binding", () => {
  it("executes a read-only query against the local test database", async () => {
    const result = await readDatabaseHealth(env.DB);

    expect(result).toEqual({ ok: true });
  });

  it("does not mutate the database during the health probe", async () => {
    const before = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'"
    ).first<{ count: number }>();

    await readDatabaseHealth(env.DB);

    const after = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'"
    ).first<{ count: number }>();

    expect(after?.count).toBe(before?.count);
  });
});
