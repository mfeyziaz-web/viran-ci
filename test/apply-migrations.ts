import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";

beforeAll(async () => {
  const testEnv = env as typeof env & {
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
    PRODUCTION_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };

  await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);
  await applyD1Migrations(
    env.PRODUCTION_MIGRATION_DB,
    testEnv.PRODUCTION_MIGRATIONS
  );
  await applyD1Migrations(
    env.SERVICE_TEST_DB,
    testEnv.PRODUCTION_MIGRATIONS
  );
  await applyD1Migrations(
    (env as typeof env & { ADMIN_BOOTSTRAP_TEST_DB: D1Database }).ADMIN_BOOTSTRAP_TEST_DB,
    testEnv.PRODUCTION_MIGRATIONS
  );
  await applyD1Migrations(
    (env as typeof env & { ADMIN_BOOTSTRAP_SERVICE_TEST_DB: D1Database }).ADMIN_BOOTSTRAP_SERVICE_TEST_DB,
    testEnv.PRODUCTION_MIGRATIONS
  );
});
