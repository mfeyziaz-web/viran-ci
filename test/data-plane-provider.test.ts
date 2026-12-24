import { describe, expect, it } from "vitest";
import {
  assertRequiredCapabilities,
  DataPlaneCapabilityError,
  DataPlaneProviderRegistry,
  DataPlaneProviderUnavailableError,
  validateDataPlaneUsageReport,
  type DataPlaneCapabilities,
  type DataPlaneUsageReport
} from "../src/providers/data-plane";

const workerProxyCapabilities: DataPlaneCapabilities = {
  providerId: "viran-worker-proxy",
  contractVersion: "1",
  protocols: ["vless", "trojan", "shadowsocks"],
  transports: ["websocket", "tcp"],
  supportsUdp: false,
  supportsPerSubscriptionQuota: true,
  supportsExpiryEnforcement: true,
  supportsSuspend: true,
  supportsResume: true,
  supportsRevoke: true,
  supportsUsageReports: true,
  usageReporting: {
    unit: "bytes",
    includesUpload: true,
    includesDownload: true,
    durableAcrossRuntimeRestart: true,
    idempotentEvents: true
  }
};

const validReport: DataPlaneUsageReport = {
  batchId: "batch-001",
  idempotencyKey: "usage:lease-001:epoch-1:seq-1",
  sourceInstanceId: "worker-instance-001",
  measurementEpoch: "epoch-1",
  sequenceNumber: 1,
  subscriptionId: "subscription-001",
  assignmentId: "assignment-001",
  workerId: "worker-001",
  leaseId: "lease-001",
  bytesUp: 1200,
  bytesDown: 3400,
  observedAt: 1_800_000_000_000
};

describe("VIRAN data-plane provider boundary", () => {
  it("fails closed when the requested provider is not configured", () => {
    const registry = new DataPlaneProviderRegistry();

    expect(() => registry.require("viran-worker-proxy"))
      .toThrow(DataPlaneProviderUnavailableError);
  });

  it("rejects UDP when the selected Worker runtime does not support it", () => {
    expect(() => assertRequiredCapabilities(workerProxyCapabilities, {
      protocol: "vless",
      transport: "websocket",
      requireUdp: true
    })).toThrow(DataPlaneCapabilityError);
  });

  it("accepts a TCP/WebSocket capability set with durable bidirectional accounting", () => {
    expect(() => assertRequiredCapabilities(workerProxyCapabilities, {
      protocol: "vless",
      transport: "websocket",
      requireQuotaEnforcement: true,
      requireExpiryEnforcement: true,
      requireUsageReports: true,
      requireDurableUsage: true,
      requireUploadAndDownload: true
    })).not.toThrow();
  });

  it("sums upload and download bytes without converting units", () => {
    expect(validateDataPlaneUsageReport(validReport)).toBe(4600);
  });

  it("rejects unsafe or negative traffic counters", () => {
    expect(() => validateDataPlaneUsageReport({
      ...validReport,
      bytesUp: -1
    })).toThrow("invalid_usage_report_bytes");

    expect(() => validateDataPlaneUsageReport({
      ...validReport,
      bytesDown: Number.MAX_SAFE_INTEGER
    })).toThrow("usage_report_bytes_overflow");
  });

  it("rejects reports without stable source identity and sequence", () => {
    expect(() => validateDataPlaneUsageReport({
      ...validReport,
      sourceInstanceId: ""
    })).toThrow("invalid_usage_report_identity");

    expect(() => validateDataPlaneUsageReport({
      ...validReport,
      sequenceNumber: -1
    })).toThrow("invalid_usage_report_sequence");
  });
});
