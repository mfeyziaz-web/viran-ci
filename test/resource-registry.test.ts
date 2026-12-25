import { describe, expect, it } from "vitest";
import {
  RESOURCE_REGISTRY,
  RESOURCE_REGISTRY_VERSION,
  getReservableResourceDefinition,
  getResourceRegistryEntry,
  validateCapacityPoolContract,
  validateResourceDemandSnapshot,
  type ResourceDemandSnapshot
} from "../src/services/resource-registry";

function snapshot(items: ResourceDemandSnapshot["items"]): ResourceDemandSnapshot {
  return {
    registryVersion: RESOURCE_REGISTRY_VERSION,
    profileId: "mvp-shared-profile",
    profileVersion: 1,
    items
  };
}

describe("offline Resource Registry", () => {
  it("contains no enabled reservable resource until operational evidence is approved", () => {
    expect(RESOURCE_REGISTRY.some(entry =>
      "allowedAccountingModes" in entry && entry.enabled
    )).toBe(false);
    expect(getReservableResourceDefinition("concurrent_session_slots")).toBeNull();
    expect(getReservableResourceDefinition("assignment_commitment_slots")).toBeNull();
  });

  it("distinguishes candidate, telemetry, and out-of-MVP resources", () => {
    expect(getResourceRegistryEntry("concurrent_session_slots")?.category).toBe("candidate");
    expect(getResourceRegistryEntry("active_connections")?.category).toBe("telemetry");
    expect(getResourceRegistryEntry("gateway_tunnel_slots")?.category).toBe("excluded");
  });

  it("rejects a registry version mismatch", () => {
    const input = snapshot([]);
    input.registryVersion = "viran-resource-registry-old";
    expect(validateResourceDemandSnapshot(input)).toEqual({
      status: "rejected",
      code: "registry_version_mismatch"
    });
  });

  it("rejects an invalid profile identity", () => {
    const input = { ...snapshot([]), profileVersion: 0 };
    expect(validateResourceDemandSnapshot(input)).toMatchObject({
      status: "rejected",
      code: "invalid_profile_identity"
    });
  });

  it("rejects an empty demand profile", () => {
    expect(validateResourceDemandSnapshot(snapshot([]))).toMatchObject({
      status: "rejected",
      code: "empty_resource_demand"
    });
  });

  it("rejects unknown resource types", () => {
    expect(validateResourceDemandSnapshot(snapshot([{
      resourceType: "made_up_capacity",
      amount: 1,
      unit: "slot",
      accountingMode: "commitment",
      measurementKind: "cumulative",
      scope: "worker"
    }]))).toMatchObject({
      status: "rejected",
      code: "resource_unknown",
      resourceType: "made_up_capacity"
    });
  });

  it("rejects candidate resources even when their proposed unit matches", () => {
    expect(validateResourceDemandSnapshot(snapshot([{
      resourceType: "concurrent_session_slots",
      amount: 1,
      unit: "connection",
      accountingMode: "measured",
      measurementKind: "gauge",
      scope: "worker"
    }]))).toMatchObject({
      status: "rejected",
      code: "resource_not_reservable",
      resourceType: "concurrent_session_slots"
    });
  });

  it("rejects telemetry metrics as reservation demand", () => {
    expect(validateResourceDemandSnapshot(snapshot([{
      resourceType: "active_connections",
      amount: 10,
      unit: "connection",
      accountingMode: "measured",
      measurementKind: "gauge",
      scope: "worker"
    }]))).toMatchObject({
      status: "rejected",
      code: "resource_not_reservable",
      resourceType: "active_connections"
    });
  });

  it("rejects duplicate resource demand entries", () => {
    const item = {
      resourceType: "active_connections",
      amount: 1,
      unit: "connection",
      accountingMode: "measured" as const,
      measurementKind: "gauge" as const,
      scope: "worker" as const
    };
    expect(validateResourceDemandSnapshot(snapshot([item, item]))).toMatchObject({
      status: "rejected",
      code: "duplicate_resource_demand"
    });
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid demand amount %s",
    amount => {
      expect(validateResourceDemandSnapshot(snapshot([{
        resourceType: "active_connections",
        amount,
        unit: "connection",
        accountingMode: "measured",
        measurementKind: "gauge",
        scope: "worker"
      }]))).toMatchObject({
        status: "rejected",
        code: "invalid_resource_demand"
      });
    }
  );

  it("rejects malformed demand records", () => {
    expect(validateResourceDemandSnapshot(snapshot([null as never]))).toMatchObject({
      status: "rejected",
      code: "invalid_resource_demand"
    });
  });

  it("fails closed for every current registry entry when used as demand", () => {
    for (const entry of RESOURCE_REGISTRY) {
      if (entry.category === "excluded" || entry.category === "candidate") {
        expect(getReservableResourceDefinition(entry.resourceType)).toBeNull();
      } else {
        expect(entry.category).toBe("telemetry");
        expect(getReservableResourceDefinition(entry.resourceType)).toBeNull();
      }
    }
  });

  it("does not accept an unknown or NULL operational pool limit", () => {
    expect(validateCapacityPoolContract("concurrent_session_slots", {
      resourceType: "concurrent_session_slots",
      unit: "connection",
      accountingMode: "measured",
      measurementKind: "gauge",
      scope: "worker",
      operationalLimit: null
    })).toBe(false);
  });

  it("does not make a candidate pool reservable by matching its fields", () => {
    expect(validateCapacityPoolContract("assignment_commitment_slots", {
      resourceType: "assignment_commitment_slots",
      unit: "assignment",
      accountingMode: "commitment",
      measurementKind: "cumulative",
      scope: "account",
      operationalLimit: 100
    })).toBe(false);
  });
});
