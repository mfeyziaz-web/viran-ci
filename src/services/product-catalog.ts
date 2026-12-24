export interface ProductCatalogEnv {
  DB: D1Database;
}

export interface ActiveProductCatalogItem {
  productId: string;
  versionId: string;
  code: string;
  name: string;
  description: string | null;
  quotaBytes: number;
  durationSeconds: number;
  priceIrr: number;
  displayQuotaValue: number;
  displayQuotaUnit: "GB" | "GiB";
}

export interface ListActiveProductsOptions {
  nowMs: number;
  limit?: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function validateOptions(options: ListActiveProductsOptions): number {
  if (!Number.isSafeInteger(options.nowMs) || options.nowMs < 0) {
    throw new Error("invalid_product_catalog_timestamp");
  }

  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new Error("invalid_product_catalog_limit");
  }
  return limit;
}

/**
 * Returns only products whose product and version are both active and whose
 * optional sale window includes nowMs. This is a read-only customer catalog;
 * it does not reserve funds, create orders, or provision infrastructure.
 */
export async function listActiveProducts(
  env: ProductCatalogEnv,
  options: ListActiveProductsOptions
): Promise<ActiveProductCatalogItem[]> {
  const limit = validateOptions(options);
  const result = await env.DB.prepare(`
    SELECT
      p.id AS productId,
      pv.id AS versionId,
      p.code AS code,
      p.name AS name,
      p.description AS description,
      pv.quota_bytes AS quotaBytes,
      pv.duration_seconds AS durationSeconds,
      pv.price_irr AS priceIrr,
      pv.display_quota_value AS displayQuotaValue,
      pv.display_quota_unit AS displayQuotaUnit
    FROM products p
    JOIN product_versions pv ON pv.product_id = p.id
    WHERE p.status = 'active'
      AND pv.status = 'active'
      AND (pv.valid_from IS NULL OR pv.valid_from <= ?)
      AND (pv.valid_until IS NULL OR pv.valid_until > ?)
    ORDER BY pv.price_irr ASC, p.code ASC, pv.version_number DESC
    LIMIT ?
  `).bind(options.nowMs, options.nowMs, limit).all<ActiveProductCatalogItem>();

  return result.results.map((row) => ({
    ...row,
    quotaBytes: Number(row.quotaBytes),
    durationSeconds: Number(row.durationSeconds),
    priceIrr: Number(row.priceIrr),
    displayQuotaValue: Number(row.displayQuotaValue)
  }));
}
