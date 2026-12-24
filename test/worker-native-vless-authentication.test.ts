import { describe, expect, it } from "vitest";
import {
  authenticateVlessTcpRequest,
  type VlessCredentialResolver
} from "../src/providers/worker-native/vless-authentication";
import type { ActiveCredentialResolution } from "../src/services/active-credential-resolver";

const USER_ID = "00112233-4455-6677-8899-aabbccddeeff";
const NOW = 1_800_000_000_000;

function requestBytes(userId = USER_ID): Uint8Array {
  const hex = userId.replace(/-/g, "");
  const uuid = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    uuid[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const host = new TextEncoder().encode("example.com");
  return new Uint8Array([
    0, ...uuid, 0, 1, 0x01, 0xbb, 0x02, host.length, ...host, 0xde, 0xad
  ]);
}

function activeCredential(overrides: Partial<Extract<ActiveCredentialResolution, {status:"active"}>> = {}):
  Extract<ActiveCredentialResolution, {status:"active"}> {
  return {
    status: "active",
    credentialId: "credential-1",
    subscriptionId: "subscription-1",
    customerUserId: "customer-1",
    credentialVersion: 3,
    credentialType: "vless",
    vlessUserId: USER_ID,
    configText: "vless://private-config",
    assignmentId: "assignment-1",
    workerId: "worker-1",
    serviceUrl: "https://edge.example.test",
    expiresAt: NOW + 60_000,
    ...overrides
  };
}

describe("VLESS credential authentication", () => {
  it("resolves the parsed UUID and returns only the minimum connection identity", async () => {
    let resolvedUserId = "";
    const resolver: VlessCredentialResolver = async (userId, now) => {
      resolvedUserId = userId;
      expect(now).toBe(NOW);
      return activeCredential();
    };

    const result = await authenticateVlessTcpRequest(requestBytes(), NOW, resolver);

    expect(resolvedUserId).toBe(USER_ID);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.identity).toEqual({
      credentialId: "credential-1",
      credentialVersion: 3,
      subscriptionId: "subscription-1",
      assignmentId: "assignment-1",
      workerId: "worker-1",
      vlessUserId: USER_ID,
      expiresAt: NOW + 60_000
    });
    expect("configText" in result.identity).toBe(false);
    expect(result.request.host).toBe("example.com");
    expect(result.request.port).toBe(443);
    expect(result.request.initialPayload).toEqual(new Uint8Array([0xde, 0xad]));
  });

  it("rejects unknown, inactive or mismatched credentials", async () => {
    const unknown: VlessCredentialResolver = async () => ({
      status: "rejected",
      code: "credential_not_found_or_inactive"
    });
    const inactive = await authenticateVlessTcpRequest(requestBytes(), NOW, unknown);
    expect(inactive).toEqual({ status: "rejected", code: "credential_not_authorized" });

    const mismatched: VlessCredentialResolver = async () =>
      activeCredential({ vlessUserId: "ffeeddcc-bbaa-9988-7766-554433221100" });
    const mismatch = await authenticateVlessTcpRequest(requestBytes(), NOW, mismatched);
    expect(mismatch).toEqual({ status: "rejected", code: "credential_not_authorized" });
  });

  it("fails closed when the credential resolver is unavailable", async () => {
    const result = await authenticateVlessTcpRequest(
      requestBytes(),
      NOW,
      async () => { throw new Error("database unavailable"); }
    );
    expect(result).toEqual({
      status: "rejected",
      code: "credential_resolution_unavailable"
    });
  });

  it("preserves incomplete and malformed VLESS parsing outcomes without resolving credentials", async () => {
    let called = false;
    const resolver: VlessCredentialResolver = async () => {
      called = true;
      return activeCredential();
    };
    const incomplete = await authenticateVlessTcpRequest(new Uint8Array([0, 1]), NOW, resolver);
    const malformed = await authenticateVlessTcpRequest(
      new Uint8Array([1, ...requestBytes().slice(1)]), NOW, resolver
    );
    expect(incomplete).toEqual({ status: "incomplete" });
    expect(malformed).toEqual({ status: "rejected", code: "unsupported_vless_version" });
    expect(called).toBe(false);
  });

  it("rejects invalid timestamps before invoking the resolver", async () => {
    let called = false;
    const result = await authenticateVlessTcpRequest(
      requestBytes(),
      0,
      async () => {
        called = true;
        return activeCredential();
      }
    );
    expect(result).toEqual({
      status: "rejected",
      code: "invalid_vless_authentication_input"
    });
    expect(called).toBe(false);
  });
});
