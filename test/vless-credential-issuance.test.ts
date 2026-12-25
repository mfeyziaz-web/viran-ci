import { describe, expect, it } from "vitest";
import { decryptCredentialPayload } from "../src/services/credential-crypto";
import { computeCredentialLookupHash } from "../src/services/active-credential-resolver";
import { prepareVlessCredential } from "../src/services/vless-credential-issuance";

const lookupSecret = "credential-lookup-secret-material-with-at-least-32-bytes";

function keyrings() {
  const bytes = new Uint8Array(32).fill(73);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encryption = btoa(binary)
    .replaceAll("=", "")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
  return {
    encryptionKeys: [{
      version: 3,
      secretBase64Url: encryption,
      status: "active" as const
    }],
    lookupKeys: [{
      version: 7,
      secret: lookupSecret,
      status: "active" as const
    }]
  };
}

function input() {
  return {
    credentialId: "cred_test_001",
    credentialVersion: 1,
    subscriptionId: "sub_test_001",
    assignmentId: "assignment_test_001",
    workerId: "worker_test_001",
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
    displayName: "Customer One",
    ...keyrings()
  };
}

describe("prepareVlessCredential", () => {
  it("creates an endpoint-bound config, encrypted envelope and keyed lookup digest", async () => {
    const prepared = await prepareVlessCredential(input());
    const url = new URL(prepared.configText);

    expect(prepared.credentialId).toBe("cred_test_001");
    expect(prepared.credentialKeyVersion).toBe(3);
    expect(prepared.lookupKeyVersion).toBe(7);
    expect(prepared.endpointRevision).toBe("rev-2026-01");
    expect(url.protocol).toBe("vless:");
    expect(url.hostname).toBe("edge.example.com");
    expect(url.port).toBe("443");
    expect(url.searchParams.get("security")).toBe("tls");
    expect(url.searchParams.get("type")).toBe("ws");
    expect(url.searchParams.get("path")).toBe("/vless");
    expect(url.searchParams.get("sni")).toBe("tls.example.com");
    expect(url.searchParams.get("host")).toBe("host.example.com");
    expect(decodeURIComponent(url.hash.slice(1))).toBe("Customer One");
    expect(prepared.configText).not.toContain("cloudflare");
    expect(prepared.configText).not.toContain("account");

    const plaintext = await decryptCredentialPayload(
      prepared.credentialCiphertext,
      prepared.credentialKeyVersion,
      {
        credentialId: prepared.credentialId,
        credentialVersion: prepared.credentialVersion
      },
      input().encryptionKeys
    );
    expect(plaintext).not.toBeNull();
    const envelope = JSON.parse(plaintext!) as Record<string, unknown>;
    expect(envelope).toEqual({
      schemaVersion: 1,
      credentialUserId: prepared.credentialUserId,
      configText: prepared.configText
    });
    await expect(computeCredentialLookupHash(
      prepared.credentialUserId,
      lookupSecret
    )).resolves.toBe(prepared.lookupHash);
  });

  it("does not reuse a VLESS UUID across independent preparations", async () => {
    const first = await prepareVlessCredential(input());
    const second = await prepareVlessCredential({
      ...input(),
      credentialId: "cred_test_002"
    });
    expect(first.credentialUserId).not.toBe(second.credentialUserId);
  });

  it("rejects endpoint metadata that is not bound to the Worker service URL", async () => {
    await expect(prepareVlessCredential({
      ...input(),
      endpointMetadataJson: JSON.stringify({
        schemaVersion: 1,
        protocol: "vless",
        transport: "ws",
        publicBaseUrl: "https://other.example.com",
        webSocketPath: "/vless",
        endpointRevision: "rev-1"
      })
    })).rejects.toThrow("vless_endpoint_metadata_invalid");
  });

  it("rejects malformed metadata JSON without exposing parser errors", async () => {
    await expect(prepareVlessCredential({
      ...input(),
      endpointMetadataJson: "{"
    })).rejects.toThrow("vless_endpoint_metadata_invalid");
  });

  it("rejects invalid identity, display name and lookup keyring", async () => {
    await expect(prepareVlessCredential({
      ...input(),
      assignmentId: ""
    })).rejects.toThrow("invalid_vless_credential_issuance_input");
    await expect(prepareVlessCredential({
      ...input(),
      displayName: " customer "
    })).rejects.toThrow("invalid_vless_credential_issuance_input");
    await expect(prepareVlessCredential({
      ...input(),
      lookupKeys: []
    })).rejects.toThrow("credential_lookup_keyring_invalid");
  });
});
