/**
 * Offline, versioned Resource Registry contract.
 *
 * No resource is currently approved as reservable. Candidate and telemetry
 * entries are intentionally non-reservable until authoritative capacity,
 * attribution, accounting, freshness, and concurrency evidence is approved.
 */
export const RESOURCE_REGISTRY_VERSION = "viran-resource-registry-v1";

export type ResourceScope = "account" | "worker" | "assignment";
export type ResourceAccountingMode = "measured" | "commitment";
export type ResourceMeasurementKind = "cumulative" | "delta" | "gauge";

export type ReservableResourceDefinition = {
  category: "reservable";
  resourceType: string;
  unit: string;
  allowedAccountingModes: readonly ResourceAccountingMode[];
  measurementKind: ResourceMeasurementKind;
  scopeSupport: readonly ResourceScope[];
  authoritativeSource: string;
  attributionRequired: "assignment";
  enabled: true;
};

export type CandidateResourceDefinition = {
  category: "candidate";
  resourceType: string;
  proposedUnit: string | null;
  reason: string;
  enabled: false;
};

export type TelemetryResourceDefinition = {
  category: "telemetry";
  resourceType: string;
  unit: string | null;
  measurementKind: ResourceMeasurementKind | "windowed";
  scopeSupport: readonly ResourceScope[];
  enabled: false;
};

export type ExcludedResourceDefinition = {
  category: "excluded";
  resourceType: string;
  proposedUnit: string | null;
  reason: string;
  enabled: false;
};

export type ResourceRegistryEntry =
  | ReservableResourceDefinition
  | CandidateResourceDefinition
  | TelemetryResourceDefinition
  | ExcludedResourceDefinition;

/**
 * These entries reflect the approved classification only. In particular,
 * candidate names are not capacity promises and cannot be used in a profile.
 */
export const RESOURCE_REGISTRY = [
  {
    category: "candidate",
    resourceType: "concurrent_session_slots",
    proposedUnit: "connection",
    reason: "Requires exact active-connection attribution, an authoritative operational ceiling, and load/concurrency proof.",
    enabled: false
  },
  {
    category: "candidate",
    resourceType: "assignment_commitment_slots",
    proposedUnit: "assignment",
    reason: "Policy commitment candidate only; it is not a measured Cloudflare technical capacity.",
    enabled: false
  },
  {
    category: "excluded",
    resourceType: "gateway_tunnel_slots",
    proposedUnit: "tunnel",
    reason: "Outside the current MVP unless an independent Gateway datapath is introduced and proven.",
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "heartbeat_age_ms",
    unit: "ms",
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "service_check_latency_ms",
    unit: "ms",
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "service_error_rate_bps",
    unit: "basis_points",
    measurementKind: "windowed",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "active_connections",
    unit: "connection",
    measurementKind: "gauge",
    scopeSupport: ["worker", "assignment"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "worker_request_rate",
    unit: "requests_per_second",
    measurementKind: "windowed",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "worker_compute_usage",
    unit: null,
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "usage_queue_depth",
    unit: "batches",
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "usage_queue_oldest_age_ms",
    unit: "ms",
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "usage_queue_ack_latency_ms",
    unit: "ms",
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "account_api_failure_count",
    unit: "count_per_window",
    measurementKind: "windowed",
    scopeSupport: ["account"],
    enabled: false
  },
  {
    category: "telemetry",
    resourceType: "worker_memory_pressure",
    unit: null,
    measurementKind: "gauge",
    scopeSupport: ["worker"],
    enabled: false
  }
] as const satisfies readonly ResourceRegistryEntry[];

export type ResourceDemandItem = {
  resourceType: string;
  amount: number;
  unit: string;
  accountingMode: ResourceAccountingMode;
  measurementKind: ResourceMeasurementKind;
  scope: ResourceScope;
};

export type ResourceDemandSnapshot = {
  registryVersion: string;
  profileId: string;
  profileVersion: number;
  items: readonly ResourceDemandItem[];
};

export type ResourceDemandValidationResult =
  | { status: "valid"; items: readonly ResourceDemandItem[] }
  | {
      status: "rejected";
      code:
        | "registry_version_mismatch"
        | "invalid_profile_identity"
        | "empty_resource_demand"
        | "invalid_resource_demand"
        | "duplicate_resource_demand"
        | "resource_unknown"
        | "resource_not_reservable"
        | "resource_contract_mismatch";
      resourceType?: string;
    };

export type CapacityPoolContract = {
  resourceType: string;
  unit: string;
  accountingMode: ResourceAccountingMode;
  measurementKind: ResourceMeasurementKind;
  scope: ResourceScope;
  operationalLimit: number | null;
};

const registryByType = new Map<string, ResourceRegistryEntry>(
  RESOURCE_REGISTRY.map(entry => [entry.resourceType, entry])
);

export function getResourceRegistryEntry(resourceType: string): ResourceRegistryEntry | null {
  return registryByType.get(resourceType) ?? null;
}

export function getReservableResourceDefinition(
  resourceType: string
): ReservableResourceDefinition | null {
  const entry = getResourceRegistryEntry(resourceType);
  return entry?.category === "reservable" && entry.enabled ? entry : null;
}

/**
 * Validates an immutable checkout snapshot against the exact registry version.
 * The current registry intentionally has zero enabled reservable resources, so
 * every non-empty demand currently fails closed rather than inventing capacity.
 */
export function validateResourceDemandSnapshot(
  snapshot: ResourceDemandSnapshot
): ResourceDemandValidationResult {
  if (!snapshot || snapshot.registryVersion !== RESOURCE_REGISTRY_VERSION) {
    return { status: "rejected", code: "registry_version_mismatch" };
  }
  if (typeof snapshot.profileId !== "string" || snapshot.profileId.length < 1 ||
      snapshot.profileId.length > 128 ||
      !Number.isSafeInteger(snapshot.profileVersion) || snapshot.profileVersion < 1) {
    return { status: "rejected", code: "invalid_profile_identity" };
  }
  if (!Array.isArray(snapshot.items) || snapshot.items.length === 0) {
    return { status: "rejected", code: "empty_resource_demand" };
  }

  const seen = new Set<string>();
  for (const item of snapshot.items) {
    if (!item || typeof item !== "object" ||
        typeof item.resourceType !== "string" || item.resourceType.length < 1 ||
        !Number.isSafeInteger(item.amount) || item.amount <= 0 ||
        typeof item.unit !== "string" || item.unit.length < 1 ||
        !["measured", "commitment"].includes(item.accountingMode) ||
        !["cumulative", "delta", "gauge"].includes(item.measurementKind) ||
        !["account", "worker", "assignment"].includes(item.scope)) {
      return { status: "rejected", code: "invalid_resource_demand" };
    }
    if (seen.has(item.resourceType)) {
      return { status: "rejected", code: "duplicate_resource_demand", resourceType: item.resourceType };
    }
    seen.add(item.resourceType);
  }

  // Check identity/uniqueness before registry eligibility so duplicate input
  // is rejected deterministically even when its resource is not reservable.
  for (const item of snapshot.items) {
    const definition = getResourceRegistryEntry(item.resourceType);
    if (!definition) {
      return { status: "rejected", code: "resource_unknown", resourceType: item.resourceType };
    }
    if (definition.category !== "reservable" || !definition.enabled) {
      return { status: "rejected", code: "resource_not_reservable", resourceType: item.resourceType };
    }
    if (definition.unit !== item.unit ||
        !definition.allowedAccountingModes.includes(item.accountingMode) ||
        definition.measurementKind !== item.measurementKind ||
        !definition.scopeSupport.includes(item.scope) ||
        definition.attributionRequired !== "assignment") {
      return { status: "rejected", code: "resource_contract_mismatch", resourceType: item.resourceType };
    }
  }

  return { status: "valid", items: snapshot.items.map(item => ({ ...item })) };
}

export function validateCapacityPoolContract(
  resourceType: string,
  pool: CapacityPoolContract
): boolean {
  const definition = getReservableResourceDefinition(resourceType);
  return definition !== null &&
    pool.resourceType === definition.resourceType &&
    pool.unit === definition.unit &&
    definition.allowedAccountingModes.includes(pool.accountingMode) &&
    pool.measurementKind === definition.measurementKind &&
    definition.scopeSupport.includes(pool.scope) &&
    Number.isSafeInteger(pool.operationalLimit) &&
    (pool.operationalLimit as number) >= 0;
}
