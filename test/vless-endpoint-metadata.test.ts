import { describe, expect, it } from "vitest";
import {
  parseVlessWebSocketEndpointMetadata,
  type VlessWebSocketEndpointMetadataV1
} from "../src/services/vless-endpoint-metadata";

const SERVICE_URL = "https://edge.example.test";
const VALID: VlessWebSocketEndpointMetadataV1 = {
  schemaVersion: 1,
  protocol: "vless",
  transport: "ws",
  publicBaseUrl: SERVICE_URL,
  webSocketPath: "/ws",
  endpointRevision: "worker-deploy-17"
};

describe("VLESS endpoint metadata contract", () => {
  it("accepts an explicit versioned HTTPS WebSocket endpoint", () => {
    expect(parseVlessWebSocketEndpointMetadata(VALID, SERVICE_URL)).toEqual(VALID);
  });

  it("normalizes explicit DNS-only SNI and WebSocket Host overrides", () => {
    expect(parseVlessWebSocketEndpointMetadata({
      ...VALID,
      tlsServerName: "TLS.Example.Test",
      webSocketHost: "WS.Example.Test"
    }, SERVICE_URL)).toMatchObject({
      tlsServerName: "tls.example.test",
      webSocketHost: "ws.example.test"
    });
  });

  it("accepts DNS names at the 63-character label and 253-character total boundaries", () => {
    const maxLabel = "a".repeat(63);
    const maxName = [
      "a".repeat(63),
      "b".repeat(63),
      "c".repeat(63),
      "d".repeat(61)
    ].join(".");
    expect(maxName).toHaveLength(253);
    expect(parseVlessWebSocketEndpointMetadata({
      ...VALID,
      tlsServerName: maxLabel + ".example",
      webSocketHost: maxName
    }, SERVICE_URL)).not.toBeNull();
  });

  it.each([
    ["tlsServerName", "a".repeat(64) + ".example"],
    ["webSocketHost", "a".repeat(64) + ".example"],
    ["tlsServerName", ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(62)].join(".")],
    ["webSocketHost", ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(62)].join(".")],
    ["tlsServerName", "-edge.example"],
    ["webSocketHost", "edge-.example"],
    ["tlsServerName", "edge_name.example"],
    ["webSocketHost", "edge..example"]
  ] as const)("rejects DNS override with invalid label boundaries: %s=%s", (field, value) => {
    expect(parseVlessWebSocketEndpointMetadata({
      ...VALID,
      [field]: value
    }, SERVICE_URL)).toBeNull();
  });

  it.each([
    [{ ...VALID, schemaVersion: 2 }],
    [{ ...VALID, protocol: "trojan" }],
    [{ ...VALID, transport: "tcp" }],
    [{ ...VALID, webSocketPath: "" }],
    [{ ...VALID, webSocketPath: "ws" }],
    [{ ...VALID, webSocketPath: "//evil.example/ws" }],
    [{ ...VALID, webSocketPath: "/ws?x=1" }],
    [{ ...VALID, webSocketPath: "/ws#fragment" }],
    [{ ...VALID, webSocketPath: "/a/../ws" }],
    [{ ...VALID, webSocketPath: "/%2e%2e/ws" }],
    [{ ...VALID, webSocketPath: "/%2E%2E/ws" }],
    [{ ...VALID, webSocketPath: "/%2e./ws" }],
    [{ ...VALID, webSocketPath: "/.%2e/ws" }],
    [{ ...VALID, webSocketPath: "/ws%2f..%2fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%2F..%2Fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%5c..%5cadmin" }],
    [{ ...VALID, webSocketPath: "/ws%5C..%5Cadmin" }],
    [{ ...VALID, webSocketPath: "/%252e%252e/ws" }],
    [{ ...VALID, webSocketPath: "/ws%252f..%252fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%255c..%255cadmin" }],
    [{ ...VALID, webSocketPath: "/ws%3fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%3Fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%23fragment" }],
    [{ ...VALID, webSocketPath: "/ws%23Fragment" }],
    [{ ...VALID, webSocketPath: "/ws%00admin" }],
    [{ ...VALID, webSocketPath: "/ws%09admin" }],
    [{ ...VALID, webSocketPath: "/ws%20admin" }],
    [{ ...VALID, webSocketPath: "/ws%7fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%0Aadmin" }],
    [{ ...VALID, webSocketPath: "/ws%C2%80admin" }],
    [{ ...VALID, webSocketPath: "/ws%C2%85admin" }],
    [{ ...VALID, webSocketPath: "/ws%C2%9Fadmin" }],
    [{ ...VALID, webSocketPath: "/ws%C2%81admin" }],
    [{ ...VALID, webSocketPath: "/ws%C2%9Eadmin" }],
    [{ ...VALID, webSocketPath: "/ws\u0080admin" }],
    [{ ...VALID, webSocketPath: "/ws\u009Fadmin" }],
    [{ ...VALID, webSocketPath: "/ws\u0085admin" }],
    [{ ...VALID, webSocketPath: "/%zz" }],
    [{ ...VALID, endpointRevision: "" }],
    [{ ...VALID, unexpected: true }],
    [{ ...VALID, tlsServerName: "not a dns name" }],
    [{ ...VALID, tlsServerName: "127.0.0.1" }],
    [{ ...VALID, tlsServerName: "127.1" }],
    [{ ...VALID, tlsServerName: "127.0.1" }],
    [{ ...VALID, tlsServerName: "0177.0.0.1" }],
    [{ ...VALID, tlsServerName: "127.000.000.001" }],
    [{ ...VALID, tlsServerName: "0x7f.1" }],
    [{ ...VALID, tlsServerName: "0x7f000001" }],
    [{ ...VALID, tlsServerName: "2130706433" }],
    [{ ...VALID, webSocketHost: "bad..host" }],
    [{ ...VALID, webSocketHost: "192.0.2.10" }],
    [{ ...VALID, webSocketHost: "127.1" }],
    [{ ...VALID, webSocketHost: "127.0.1" }],
    [{ ...VALID, webSocketHost: "0177.0.0.1" }],
    [{ ...VALID, webSocketHost: "127.000.000.001" }],
    [{ ...VALID, webSocketHost: "0x7f.1" }],
    [{ ...VALID, webSocketHost: "0x7f000001" }],
    [{ ...VALID, webSocketHost: "2130706433" }]
  ])("rejects malformed or ambiguous metadata", metadata => {
    expect(parseVlessWebSocketEndpointMetadata(metadata, SERVICE_URL)).toBeNull();
  });

  it.each([
    "http://edge.example.test",
    "https://user@edge.example.test",
    "https://edge.example.test/base",
    "https://other.example.test",
    "https://edge.example.test?query=1",
    "https://edge.example.test:8443"
  ])("rejects a service URL that cannot bind the metadata: %s", serviceUrl => {
    expect(parseVlessWebSocketEndpointMetadata(VALID, serviceUrl)).toBeNull();
  });

  it("rejects metadata whose public base URL differs from the Worker URL", () => {
    expect(parseVlessWebSocketEndpointMetadata({
      ...VALID,
      publicBaseUrl: "https://other.example.test"
    }, SERVICE_URL)).toBeNull();
  });

  it("accepts only canonical origin spelling for the public base URL", () => {
    expect(parseVlessWebSocketEndpointMetadata({
      ...VALID,
      publicBaseUrl: "https://EDGE.example.test/"
    }, SERVICE_URL)).toBeNull();
  });

  it("accepts non-control Unicode characters adjacent to the C1 range", () => {
    const parsed = parseVlessWebSocketEndpointMetadata({
      ...VALID,
      webSocketPath: "/ws%C2%A0admin"
    }, SERVICE_URL);
    expect(parsed?.webSocketPath).toBe("/ws%C2%A0admin");
  });

  it("does not claim that a validated metadata object proves a live route", () => {
    const parsed = parseVlessWebSocketEndpointMetadata(VALID, SERVICE_URL);
    expect(parsed?.endpointRevision).toBe("worker-deploy-17");
  });
});
