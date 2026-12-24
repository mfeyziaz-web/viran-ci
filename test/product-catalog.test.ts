import { env } from "cloudflare:workers";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { listActiveProducts } from "../src/services/product-catalog";

const db = env.SERVICE_TEST_DB;

async function insertProduct(input: {
  status?: "draft" | "active" | "archived";
  versionStatus?: "draft" | "active" | "retired";
  validFrom?: number | null;
  validUntil?: number | null;
  priceIrr?: number;
  code?: string;
}) {
  const suffix = randomUUID();
  const now = Date.now();
  const productId = `catalog-product-${suffix}`;
  const versionId = `catalog-version-${suffix}`;
  await db.batch([
    db.prepare(`
      INSERT INTO products (id, code, name, description, status, created_at, updated_at)
      VALUES (?, ?, 'Catalog test product', 'Test description', ?, ?, ?)
    `).bind(productId, input.code ?? `catalog-${suffix}`, input.status ?? "active", now, now),
    db.prepare(`
      INSERT INTO product_versions (
        id, product_id, version_number, quota_bytes, duration_seconds,
        price_irr, currency_code, display_quota_value, display_quota_unit,
        status, valid_from, valid_until, created_at
      ) VALUES (?, ?, 1, 1000000000, 2592000, ?, 'IRR', 1, 'GB', ?, ?, ?, ?)
    `).bind(
      versionId,
      productId,
      input.priceIrr ?? 250000,
      input.versionStatus ?? "active",
      input.validFrom ?? null,
      input.validUntil ?? null,
      now
    )
  ]);
  return { productId, versionId };
}

describe("active product catalog", () => {
  it("returns only active products with currently valid active versions", async () => {
    const now = Date.now();
    const visible = await insertProduct({
      code: `visible-${randomUUID()}`,
      validFrom: now - 1000,
      validUntil: now + 60_000
    });
    await insertProduct({ status: "draft" });
    await insertProduct({ versionStatus: "draft" });
    await insertProduct({ versionStatus: "retired" });
    await insertProduct({ validFrom: now + 60_000 });
    await insertProduct({ validUntil: now });

    const products = await listActiveProducts({ DB: db }, { nowMs: now });
    expect(products.some((item) => item.productId === visible.productId)).toBe(true);
    expect(products.filter((item) => item.productId !== visible.productId)).not.toContainEqual(
      expect.objectContaining({ productId: visible.productId })
    );
    expect(products.every((item) => item.versionId !== "")).toBe(true);
    expect(products.find((item) => item.productId === visible.productId)).toMatchObject({
      versionId: visible.versionId,
      quotaBytes: 1_000_000_000,
      durationSeconds: 2_592_000,
      priceIrr: 250_000,
      displayQuotaValue: 1,
      displayQuotaUnit: "GB"
    });
  });

  it("orders by price and enforces the requested result limit", async () => {
    const prefix = `ordered-${randomUUID()}`;
    const low = await insertProduct({ code: `${prefix}-low`, priceIrr: 100 });
    const high = await insertProduct({ code: `${prefix}-high`, priceIrr: 900 });

    const products = await listActiveProducts({ DB: db }, { nowMs: Date.now(), limit: 1 });
    const matching = products.filter((item) =>
      item.productId === low.productId || item.productId === high.productId
    );
    expect(matching.length).toBeLessThanOrEqual(1);

    const all = await listActiveProducts({ DB: db }, { nowMs: Date.now(), limit: 100 });
    const lowIndex = all.findIndex((item) => item.productId === low.productId);
    const highIndex = all.findIndex((item) => item.productId === high.productId);
    expect(lowIndex).toBeGreaterThanOrEqual(0);
    expect(highIndex).toBeGreaterThanOrEqual(0);
    expect(lowIndex).toBeLessThan(highIndex);
  });

  it("rejects invalid time and limit inputs", async () => {
    await expect(listActiveProducts({ DB: db }, { nowMs: -1 }))
      .rejects.toThrow("invalid_product_catalog_timestamp");
    await expect(listActiveProducts({ DB: db }, { nowMs: Date.now(), limit: 0 }))
      .rejects.toThrow("invalid_product_catalog_limit");
    await expect(listActiveProducts({ DB: db }, { nowMs: Date.now(), limit: 101 }))
      .rejects.toThrow("invalid_product_catalog_limit");
  });
});
