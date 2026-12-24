import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("VIRAN infrastructure D1 schema fixture", () => {
  it("installs the complete infrastructure and capacity table set", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    ).all<{ name: string }>();

    const names = new Set((result.results ?? []).map((row) => row.name));

    for (const required of [
      "subscriptions",
      "cloudflare_accounts",
      "workers",
      "worker_selection_decisions",
      "worker_selection_candidates",
      "worker_assignments",
      "capacity_pools",
      "capacity_reservations",
      "capacity_report_inbox",
      "capacity_observations",
      "capacity_reservation_items",
      "capacity_accounting_events",
      "worker_failover_outbox"
    ]) {
      expect(names.has(required), `missing table: ${required}`).toBe(true);
    }
  });

  it("installs the atomic failover and capacity safety triggers", async () => {
    const result = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();

    const names = new Set((result.results ?? []).map((row) => row.name));

    for (const required of [
      "trg_capacity_accounting_reserve_capacity_guard",
      "trg_failover_activation_requires_committed_capacity",
      "trg_worker_assignment_terminal_release_capacity",
      "trg_worker_terminal_health_fails_assignments",
      "trg_worker_failover_outbox_claim_guard",
      "trg_worker_failover_outbox_reclaim_guard",
      "trg_worker_failover_outbox_transition_guard",
      "trg_worker_failover_outbox_delivery_guard",
      "trg_worker_failover_outbox_identity_immutable",
      "trg_worker_failover_outbox_no_delete"
    ]) {
      expect(names.has(required), `missing trigger: ${required}`).toBe(true);
    }
  });

  it("preserves the approved measured/commitment capacity model", async () => {
    const result = await env.DB.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'capacity_pools'"
    ).first<{ sql: string }>();

    expect(result?.sql).toContain("accounting_mode");
    expect(result?.sql).toContain("'measured'");
    expect(result?.sql).toContain("'commitment'");
    expect(result?.sql).toContain("operational_limit");
  });
});

describe("VIRAN commerce provisioning migration", () => {
  it("installs the durable fenced provisioning job table", async () => {
    const db = env.PRODUCTION_MIGRATION_DB;
    const table = await db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'commerce_provisioning_jobs'"
    ).first<{ sql: string }>();
    expect(table?.sql).toContain("order_item_id");
    expect(table?.sql).toContain("'processing'");
    expect(table?.sql).toContain("'completed'");
    const result = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger'"
    ).all<{ name: string }>();
    const names = new Set((result.results ?? []).map(row => row.name));
    for (const required of [
      "trg_commerce_provisioning_job_claim_guard",
      "trg_commerce_provisioning_job_reclaim_guard",
      "trg_commerce_provisioning_job_transition_guard",
      "trg_commerce_provisioning_job_identity_immutable",
      "trg_commerce_provisioning_job_no_delete"
    ]) {
      expect(names.has(required), `missing trigger: ${required}`).toBe(true);
    }
  });
});