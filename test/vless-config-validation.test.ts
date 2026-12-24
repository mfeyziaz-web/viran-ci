import { describe, expect, it } from "vitest";
import { isVlessConfigBoundToServiceUrl } from "../src/services/vless-config-validation";

const serviceUrl = "https://edge.example.test";
const metadata = JSON.stringify({
  schemaVersion: 1,
  protocol: "vless",
  transport: "ws",
  publicBaseUrl: serviceUrl,
  webSocketPath: "/ws",
  endpointRevision: "test-revision-1"
});

describe("VLESS config endpoint binding", () => {
  it("accepts a config matching the exact metadata path and hostname", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const config = `vless://${uuid}@edge.example.test:443?security=tls&type=ws&path=%2Fws#VIRAN`;
    expect(isVlessConfigBoundToServiceUrl(config, uuid, serviceUrl, metadata)).toBe(true);
  });

  it("rejects a path mismatch", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const config = `vless://${uuid}@edge.example.test:443?security=tls&type=ws&path=%2Fother`;
    expect(isVlessConfigBoundToServiceUrl(config, uuid, serviceUrl, metadata)).toBe(false);
  });

  it("rejects missing metadata and unsupported query parameters", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const config = `vless://${uuid}@edge.example.test:443?security=tls&type=ws&path=%2Fws`;
    expect(isVlessConfigBoundToServiceUrl(config, uuid, serviceUrl, null)).toBe(false);
    expect(isVlessConfigBoundToServiceUrl(config + "&unknown=1", uuid, serviceUrl, metadata)).toBe(false);
  });

  it("requires explicitly configured SNI and Host values", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    const config = `vless://${uuid}@edge.example.test:443?security=tls&type=ws&path=%2Fws`;
    const extended = JSON.stringify({
      schemaVersion: 1,
      protocol: "vless",
      transport: "ws",
      publicBaseUrl: serviceUrl,
      webSocketPath: "/ws",
      tlsServerName: "tls.example.test",
      webSocketHost: "ws.example.test",
      endpointRevision: "test-revision-2"
    });
    expect(isVlessConfigBoundToServiceUrl(config, uuid, serviceUrl, extended)).toBe(false);
    expect(isVlessConfigBoundToServiceUrl(
      config + "&sni=tls.example.test&host=ws.example.test",
      uuid,
      serviceUrl,
      extended
    )).toBe(true);
  });
});
