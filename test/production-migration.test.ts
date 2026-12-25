import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("VIRAN versioned production baseline migration", () => {
  it("applies the complete schema to a separate local D1 database", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    ).all<{ name: string }>();

    const tableNames = result.results.map((row) => row.name);
    expect(tableNames).toContain("users");
    expect(tableNames).toContain("cloudflare_accounts");
    expect(tableNames).toContain("subscriptions");
    expect(tableNames).toContain("wallets");
    expect(tableNames).toContain("ledger_transactions");
    expect(tableNames).toContain("worker_failover_outbox");
    expect(tableNames).toContain("subscription_credential_lookup_hashes");
    expect(tableNames).toContain("audit_logs");
    expect(tableNames).toContain("admin_bootstrap_state");
    expect(tableNames).not.toContain("usage_probe_rows");
    expect(tableNames).not.toContain("probe_users");
  });


  it("creates the expected baseline schema objects", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT type, COUNT(*) AS count
      FROM sqlite_master
      WHERE type IN ('table', 'index', 'trigger')
        AND name NOT LIKE 'sqlite_%'
        AND name != 'd1_migrations'
      GROUP BY type
    `).all<{ type: string; count: number }>();

    const counts = Object.fromEntries(
      result.results.map((row) => [row.type, row.count])
    );
    expect(counts.table).toBeGreaterThanOrEqual(41);
    expect(counts.index).toBeGreaterThanOrEqual(53);
    expect(counts.trigger).toBeGreaterThanOrEqual(68);
  });

  it("installs versioned keyed credential lookup hashes without storing raw UUIDs", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).bind("subscription_credential_lookup_hashes").first<{ sql: string }>();

    expect(result?.sql).toContain("key_version");
    expect(result?.sql).toContain("lookup_hash");
    expect(result?.sql).toContain("REFERENCES subscription_credentials");
    expect(result?.sql).not.toContain("credential_user_id");
  });

  it("binds recoverable credentials to their exact assignment and worker", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "PRAGMA table_info(subscription_credentials)"
    ).all<{ name: string }>();
    const columns = new Set(result.results.map((row) => row.name));
    expect(columns.has("assignment_id")).toBe(true);
    expect(columns.has("worker_id")).toBe(true);

    const triggers = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();
    const names = new Set(triggers.results.map((row) => row.name));
    expect(names.has("trg_subscription_credential_issue_guard")).toBe(true);
    expect(names.has("trg_subscription_credential_assignment_immutable")).toBe(true);
    expect(names.has("trg_subscription_credential_lookup_insert_guard")).toBe(true);
  });

  it("installs idempotent credential issuance metadata and guards", async () => {
    const columns = await env.PRODUCTION_MIGRATION_DB.prepare(
      "PRAGMA table_info(subscription_credentials)"
    ).all<{ name: string }>();
    const columnNames = new Set(columns.results.map((row) => row.name));
    expect(columnNames.has("issuance_idempotency_key")).toBe(true);
    expect(columnNames.has("issuance_request_fingerprint")).toBe(true);
    expect(columnNames.has("issuance_fingerprint_key_version")).toBe(true);
    expect(columnNames.has("rotated_from_credential_id")).toBe(true);

    const triggers = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();
    const names = new Set(triggers.results.map((row) => row.name));
    expect(names.has("trg_subscription_credential_issue_guard")).toBe(true);
    expect(names.has("trg_subscription_credential_issuance_identity_immutable")).toBe(true);
    expect(names.has("trg_subscription_credential_lookup_insert_guard")).toBe(true);
  });

  it("installs encrypted commerce credential intents with immutable identity and fenced issue state", async () => {
    const table = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?"
    ).bind("commerce_credential_issuance_intents").first<{ sql: string }>();
    expect(table?.sql).toContain("payload_ciphertext");
    expect(table?.sql).toContain("key_version");
    expect(table?.sql).toContain("UNIQUE");
    expect(table?.sql).not.toContain("config_text");
    expect(table?.sql).not.toContain("credential_user_id");

    const triggers = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();
    const names = new Set(triggers.results.map(row => row.name));
    expect(names.has("trg_commerce_credential_intent_insert_identity_guard")).toBe(true);
    expect(names.has("trg_commerce_credential_intent_issue_guard")).toBe(true);
    expect(names.has("trg_commerce_credential_intent_transition_guard")).toBe(true);
    expect(names.has("trg_commerce_credential_intent_identity_immutable")).toBe(true);
    expect(names.has("trg_commerce_credential_intent_no_delete")).toBe(true);
  });

  it("persists Data Plane stream identity on usage batches", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "PRAGMA table_info(usage_batches)"
    ).all<{ name: string }>();

    const columns = new Set(result.results.map((row) => row.name));
    expect(columns.has("source_instance_id")).toBe(true);
    expect(columns.has("measurement_epoch")).toBe(true);
  });

  it("protects Data Plane stream identity after usage receipt", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?"
    ).bind("trg_usage_batch_state_guard").first<{ sql: string }>();

    expect(result?.sql).toContain("NEW.source_instance_id IS OLD.source_instance_id");
    expect(result?.sql).toContain("NEW.measurement_epoch IS OLD.measurement_epoch");
  });

  it("enforces foreign keys in the fresh Production schema", async () => {
    await expect(
      env.PRODUCTION_MIGRATION_DB.prepare(`
        INSERT INTO user_identities (
          id, user_id, provider, provider_user_id, created_at
        ) VALUES ('orphan-identity', 'missing-user', 'telegram', '10001', 1)
      `).run()
    ).rejects.toThrow();

    const row = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT COUNT(*) AS count FROM user_identities WHERE id = ?"
    ).bind("orphan-identity").first<{ count: number }>();
    expect(row?.count).toBe(0);
  });

  it("seeds the failover notification permission exactly once", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT id, code FROM permissions WHERE code = ?"
    ).bind("worker.failover.notify").all<{ id: string; code: string }>();

    expect(result.results).toEqual([
      {
        id: "permission-worker-failover-notify-v1",
        code: "worker.failover.notify"
      }
    ]);
  });

  it("seeds exactly the four owner-approved human roles", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT id, code FROM roles ORDER BY code"
    ).all<{ id: string; code: string }>();

    expect(result.results).toEqual([
      { id: "role-admin-v1", code: "admin" },
      { id: "role-customer-v1", code: "customer" },
      { id: "role-finance-v1", code: "finance" },
      { id: "role-operator-v1", code: "operator" }
    ]);
  });

  it("seeds exactly the owner-approved human role permission grants", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT r.code AS role_code, COUNT(*) AS count
      FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      GROUP BY r.code
      ORDER BY r.code
    `).all<{ role_code: string; count: number }>();

    expect(result.results).toEqual([
      { role_code: "admin", count: 24 },
      { role_code: "customer", count: 6 },
      { role_code: "finance", count: 9 },
      { role_code: "operator", count: 13 }
    ]);
  });

  it("limits finance permissions to finance operations and customer-owned reads", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT r.code AS role_code, COUNT(*) AS count
      FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code LIKE 'finance.%'
      GROUP BY r.code
      ORDER BY r.code
    `).all<{ role_code: string; count: number }>();

    expect(result.results).toEqual([
      { role_code: "customer", count: 3 },
      { role_code: "finance", count: 7 }
    ]);
  });

  it("does not grant role assignment authority to finance, operator, or customer", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT r.code
      FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code = 'identity.roles.assign'
    `).all<{ code: string }>();

    expect(result.results).toEqual([{ code: "admin" }]);
  });

  it("seeds the scoped order and subscription operation permissions", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT id, code FROM permissions
      WHERE code IN (?, ?)
      ORDER BY code
    `).bind(
      "commerce.orders.operations.transition",
      "subscriptions.operations.transition"
    ).all<{ id: string; code: string }>();

    expect(result.results).toEqual([
      {
        id: "permission-commerce-orders-operations-transition-v1",
        code: "commerce.orders.operations.transition"
      },
      {
        id: "permission-subscriptions-operations-transition-v1",
        code: "subscriptions.operations.transition"
      }
    ]);
  });

  it("grants scoped operation permissions only to admin and operator", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT r.code AS role_code, p.code AS permission_code
      FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code IN (?, ?)
      ORDER BY p.code, r.code
    `).bind(
      "commerce.orders.operations.transition",
      "subscriptions.operations.transition"
    ).all<{ role_code: string; permission_code: string }>();

    expect(result.results).toEqual([
      { role_code: "admin", permission_code: "commerce.orders.operations.transition" },
      { role_code: "operator", permission_code: "commerce.orders.operations.transition" },
      { role_code: "admin", permission_code: "subscriptions.operations.transition" },
      { role_code: "operator", permission_code: "subscriptions.operations.transition" }
    ]);
  });

  it("grants failover notifications only to admin and operator", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(`
      SELECT r.code
      FROM role_permissions rp
      JOIN roles r ON r.id = rp.role_id
      JOIN permissions p ON p.id = rp.permission_id
      WHERE p.code = ?
      ORDER BY r.code
    `).bind("worker.failover.notify").all<{ code: string }>();

    expect(result.results).toEqual([{ code: "admin" }, { code: "operator" }]);
  });

  it("installs critical capacity and failover integrity triggers", async () => {
    const result = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();

    const triggerNames = new Set(result.results.map((row) => row.name));
    expect(triggerNames.has("trg_worker_assignment_terminal_release_capacity")).toBe(true);
    expect(triggerNames.has("trg_worker_terminal_health_fails_assignments")).toBe(true);
    expect(triggerNames.has("trg_capacity_accounting_reserve_capacity_guard")).toBe(true);
    expect(triggerNames.has("trg_failover_activation_requires_committed_capacity")).toBe(true);
    expect(triggerNames.has("trg_subscriptions_status_transition_guard")).toBe(true);
    expect(triggerNames.has("trg_subscription_suspend_requires_safe_shutdown")).toBe(true);
    expect(triggerNames.has("trg_subscription_reactivation_requires_ready_service")).toBe(true);
  });

  it("installs Cloudflare Worker infrastructure identity without adopting legacy rows", async () => {
    const columns = await env.PRODUCTION_MIGRATION_DB.prepare(
      "PRAGMA table_info(workers)"
    ).all<{ name: string; dflt_value: string | null }>();
    const byName = new Map(columns.results.map((row) => [row.name, row]));
    expect(byName.has("cloudflare_worker_id")).toBe(true);
    expect(byName.has("latest_uploaded_version_id")).toBe(true);
    expect(byName.has("active_deployment_id")).toBe(true);
    expect(byName.has("active_version_id")).toBe(true);
    expect(byName.has("workers_dev_enabled")).toBe(true);
    expect(byName.has("previews_enabled")).toBe(true);
    expect(byName.get("infrastructure_state")?.dflt_value).toBe("'unmanaged'");
    expect(byName.has("infrastructure_checked_at")).toBe(true);
  });

  it("installs serialized and immutable Worker infrastructure operation history", async () => {
    const tables = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'"
    ).all<{ name: string }>();
    const tableNames = new Set(tables.results.map((row) => row.name));
    expect(tableNames.has("worker_infrastructure_operations")).toBe(true);
    expect(tableNames.has("worker_infrastructure_operation_events")).toBe(true);

    const triggers = await env.PRODUCTION_MIGRATION_DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();
    const triggerNames = new Set(triggers.results.map((row) => row.name));
    expect(triggerNames.has("trg_worker_infrastructure_operation_state_transition")).toBe(true);
    expect(triggerNames.has("trg_worker_infrastructure_operation_identity_immutable")).toBe(true);
    expect(triggerNames.has("trg_worker_infrastructure_event_matches_operation")).toBe(true);
    expect(triggerNames.has("trg_worker_infrastructure_events_no_update")).toBe(true);
    expect(triggerNames.has("trg_worker_infrastructure_events_no_delete")).toBe(true);
    expect(triggerNames.has("trg_worker_cloudflare_resource_id_immutable")).toBe(true);
  });
});
