/**
 * Provider-neutral contracts for VIRAN data-plane runtimes.
 *
 * This file defines boundaries only. It does not create credentials,
 * open network connections, provision workers, or claim a live service.
 */

export const DATA_PLANE_PROTOCOLS = [
  "vless",
  "trojan",
  "shadowsocks",
  "wireguard"
] as const;

export type DataPlaneProtocol = typeof DATA_PLANE_PROTOCOLS[number];
export type DataPlaneTransport = "websocket" | "tcp" | "udp";

export interface DataPlaneCapabilities {
  providerId: string;
  contractVersion: string;
  protocols: readonly DataPlaneProtocol[];
  transports: readonly DataPlaneTransport[];
  supportsUdp: boolean;
  supportsPerSubscriptionQuota: boolean;
  supportsExpiryEnforcement: boolean;
  supportsSuspend: boolean;
  supportsResume: boolean;
  supportsRevoke: boolean;
  supportsUsageReports: boolean;
  usageReporting: {
    unit: "bytes";
    includesUpload: boolean;
    includesDownload: boolean;
    durableAcrossRuntimeRestart: boolean;
    idempotentEvents: boolean;
  };
}

export interface ProvisionDataPlaneRequest {
  operationId: string;
  idempotencyKey: string;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  protocol: DataPlaneProtocol;
  quotaBytes: number;
  expiresAt: number;
  customerDisplayName: string;
}

export interface ProvisionedDataPlaneCredential {
  protocol: DataPlaneProtocol;
  format: string;
  /** Sensitive material. Never log, audit, or send to an operator channel. */
  payload: string;
  issuedAt: number;
  expiresAt: number;
}

export interface ProvisionDataPlaneResult {
  providerOperationId: string;
  status: "provisioned" | "pending";
  credential?: ProvisionedDataPlaneCredential;
}

export interface DataPlaneUsageReport {
  batchId: string;
  idempotencyKey: string;
  sourceInstanceId: string;
  measurementEpoch: string;
  sequenceNumber: number;
  subscriptionId: string;
  assignmentId: string;
  workerId: string;
  leaseId: string;
  bytesUp: number;
  bytesDown: number;
  observedAt: number;
}

export interface DataPlaneProvider {
  readonly id: string;
  getCapabilities(): Promise<DataPlaneCapabilities>;
  provision(request: ProvisionDataPlaneRequest): Promise<ProvisionDataPlaneResult>;
  suspend(assignmentId: string, idempotencyKey: string): Promise<void>;
  resume(assignmentId: string, idempotencyKey: string): Promise<void>;
  revoke(assignmentId: string, idempotencyKey: string): Promise<void>;
}

export class DataPlaneProviderUnavailableError extends Error {
  readonly code = "data_plane_provider_unavailable";

  constructor(providerId: string) {
    super(`Data-plane provider is not configured: ${providerId}`);
    this.name = "DataPlaneProviderUnavailableError";
  }
}

export class DataPlaneCapabilityError extends Error {
  readonly code = "data_plane_capability_unavailable";

  constructor(capability: string) {
    super(`Required data-plane capability is unavailable: ${capability}`);
    this.name = "DataPlaneCapabilityError";
  }
}

export class DataPlaneProviderRegistry {
  private readonly providers = new Map<string, DataPlaneProvider>();

  constructor(providers: readonly DataPlaneProvider[] = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: DataPlaneProvider): void {
    if (!provider.id.trim()) throw new Error("invalid_data_plane_provider_id");
    if (this.providers.has(provider.id)) {
      throw new Error("duplicate_data_plane_provider");
    }
    this.providers.set(provider.id, provider);
  }

  require(providerId: string): DataPlaneProvider {
    const provider = this.providers.get(providerId);
    if (!provider) throw new DataPlaneProviderUnavailableError(providerId);
    return provider;
  }
}

export function assertRequiredCapabilities(
  actual: DataPlaneCapabilities,
  required: {
    protocol: DataPlaneProtocol;
    transport: DataPlaneTransport;
    requireUdp?: boolean;
    requireQuotaEnforcement?: boolean;
    requireExpiryEnforcement?: boolean;
    requireUsageReports?: boolean;
    requireDurableUsage?: boolean;
    requireUploadAndDownload?: boolean;
  }
): void {
  if (!actual.protocols.includes(required.protocol)) {
    throw new DataPlaneCapabilityError(`protocol:${required.protocol}`);
  }
  if (!actual.transports.includes(required.transport)) {
    throw new DataPlaneCapabilityError(`transport:${required.transport}`);
  }
  if (required.requireUdp && !actual.supportsUdp) {
    throw new DataPlaneCapabilityError("udp");
  }
  if (required.requireQuotaEnforcement && !actual.supportsPerSubscriptionQuota) {
    throw new DataPlaneCapabilityError("per_subscription_quota");
  }
  if (required.requireExpiryEnforcement && !actual.supportsExpiryEnforcement) {
    throw new DataPlaneCapabilityError("expiry_enforcement");
  }
  if (required.requireUsageReports && !actual.supportsUsageReports) {
    throw new DataPlaneCapabilityError("usage_reports");
  }
  if (required.requireDurableUsage && !actual.usageReporting.durableAcrossRuntimeRestart) {
    throw new DataPlaneCapabilityError("durable_usage_reports");
  }
  if (required.requireUploadAndDownload &&
      (!actual.usageReporting.includesUpload || !actual.usageReporting.includesDownload)) {
    throw new DataPlaneCapabilityError("upload_and_download_accounting");
  }
}

const SAFE_INTEGER_MAX = Number.MAX_SAFE_INTEGER;

export function validateDataPlaneUsageReport(report: DataPlaneUsageReport): number {
  const requiredStrings = [
    report.batchId,
    report.idempotencyKey,
    report.sourceInstanceId,
    report.measurementEpoch,
    report.subscriptionId,
    report.assignmentId,
    report.workerId,
    report.leaseId
  ];

  if (requiredStrings.some(value => typeof value !== "string" || value.trim().length === 0)) {
    throw new Error("invalid_usage_report_identity");
  }
  if (!Number.isSafeInteger(report.sequenceNumber) || report.sequenceNumber < 0) {
    throw new Error("invalid_usage_report_sequence");
  }
  if (!Number.isSafeInteger(report.observedAt) || report.observedAt <= 0) {
    throw new Error("invalid_usage_report_timestamp");
  }
  for (const value of [report.bytesUp, report.bytesDown]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > SAFE_INTEGER_MAX) {
      throw new Error("invalid_usage_report_bytes");
    }
  }

  const total = report.bytesUp + report.bytesDown;
  if (!Number.isSafeInteger(total) || total > SAFE_INTEGER_MAX) {
    throw new Error("usage_report_bytes_overflow");
  }
  return total;
}
