import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: "./test/fixtures/viran-test-worker.ts",
      wrangler: {
        configPath: "./wrangler.jsonc",
        environment: "test"
      },
      miniflare: {
        compatibilityDate: "2026-12-05",
        remoteBindings: false,
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(
            path.resolve("test/fixtures/migrations")
          ),
          PRODUCTION_MIGRATIONS: await readD1Migrations(
            path.resolve("migrations")
          )
        }
      }
    }))
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"]
  }
});
