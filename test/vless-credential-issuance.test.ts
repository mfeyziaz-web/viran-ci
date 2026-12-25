import { describe, expect, it } from "vitest";
import { buildVlessCredentialConfig } from "../src/services/vless-credential-issuance";

function input() {
  return {
    serviceUrl: "https://edge.example.com",
    endpointMetadataJson: JSON.stringify({
      schemaVersion: 1,
      protocol: "vless",
      transport: "ws",
      publicBaseUrl: "https://edge.example.com",
      webSocketPath: "/vless",
      tlsServerName: "tls.example.com",
      webSocketHost: "host.example.com",
      endpointRevision: "rev-2026-01"
    }),
    displayName: "Customer One"
  };
}

describe("buildVlessCredentialConfig", () => {
  it("builds an endpoint-bound VLESS/WS/TLS config using the customer display name", () => {
    const built = buildVlessCredentialConfig(input());
    const url = new URL(built.configText);

    expect(built.endpointRevision).toBe("rev-2026-01");
    expect(url.protocol).toBe("vless:");
    expect(url.username).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(url.hostname).toBe("edge.example.com");
    expect(url.port).toBe("443");
    expect(url.searchParams.get("security")).toBe("tls");
    expect(url.searchParams.get("type")).toBe("ws");
    expect(url.searchParams.get("path")).toBe("/vless");
    expect(url.searchParams.get("sni")).toBe("tls.example.com");
    expect(url.searchParams.get("host")).toBe("host.example.com");
    expect(decodeURIComponent(url.hash.slice(1))).toBe("Customer One");
    expect(built.configText).not.toContain("cloudflare");
    expect(built.configText).not.toContain("account");
    expect(Object.keys(built).sort()).toEqual([
      "configText",
      "credentialUserId",
      "endpointRevision"
    ]);
  });

  it("does not reuse a VLESS UUID across independent preparations", () => {
    const first = buildVlessCredentialConfig(input());
    const second = buildVlessCredentialConfig(input());
    expect(first.credentialUserId).not.toBe(second.credentialUserId);
  });

  it("rejects endpoint metadata that is not bound to the Worker service URL", () => {
    expect(() => buildVlessCredentialConfig({
      ...input(),
      endpointMetadataJson: JSON.stringify({
        schemaVersion: 1,
        protocol: "vless",
        transport: "ws",
        publicBaseUrl: "https://other.example.com",
        webSocketPath: "/vless",
        endpointRevision: "rev-1"
      })
    })).toThrow("vless_endpoint_metadata_invalid");
  });

  it("rejects malformed metadata JSON without exposing parser errors", () => {
    expect(() => buildVlessCredentialConfig({
      ...input(),
      endpointMetadataJson: "{"
    })).toThrow("vless_endpoint_metadata_invalid");
  });

  it("rejects invalid service URL, display name and oversized metadata", () => {
    expect(() => buildVlessCredentialConfig({
      ...input(),
      serviceUrl: ""
    })).toThrow("invalid_vless_credential_config_input");
    expect(() => buildVlessCredentialConfig({
      ...input(),
      displayName: " customer "
    })).toThrow("invalid_vless_credential_config_input");
    expect(() => buildVlessCredentialConfig({
      ...input(),
      endpointMetadataJson: "x".repeat(16 * 1024 + 1)
    })).toThrow("invalid_vless_credential_config_input");
  });
});
