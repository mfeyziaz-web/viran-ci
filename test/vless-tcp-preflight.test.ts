import { describe, expect, it } from "vitest";
import { preflightVlessTcpRequest } from "../src/providers/worker-native/vless-tcp-preflight";

const userId = "12345678-1234-5678-9abc-def012345678";
const userBytes = Uint8Array.from([
  0x12, 0x34, 0x56, 0x78, 0x12, 0x34, 0x56, 0x78,
  0x9a, 0xbc, 0xde, 0xf0, 0x12, 0x34, 0x56, 0x78
]);

function header(host: number[], port = 443): Uint8Array {
  return Uint8Array.from([
    0x00, ...userBytes, 0x00, 0x01,
    (port >> 8) & 0xff, port & 0xff,
    0x01, ...host, 0xca, 0xfe
  ]);
}

function domainHeader(host: string, port = 443): Uint8Array {
  const domain = new TextEncoder().encode(host);
  return Uint8Array.from([
    0x00, ...userBytes, 0x00, 0x01,
    (port >> 8) & 0xff, port & 0xff,
    0x02, domain.length, ...domain, 0xca, 0xfe
  ]);
}

describe("VLESS TCP preflight", () => {
  it("returns incomplete without authorizing or opening anything", () => {
    expect(preflightVlessTcpRequest(header([1, 1, 1, 1]).subarray(0, 12), userId))
      .toEqual({ status: "incomplete" });
  });

  it("accepts a matching UUID and a policy-approved public IPv4 destination", () => {
    const result = preflightVlessTcpRequest(header([1, 1, 1, 1]), userId);
    expect(result).toMatchObject({
      status: "ready",
      canonicalHost: "1.1.1.1",
      addressFamily: 4,
      request: {
        userId,
        command: "tcp",
        host: "1.1.1.1",
        port: 443
      }
    });
    if (result.status === "ready") {
      expect(Array.from(result.request.initialPayload)).toEqual([0xca, 0xfe]);
    }
  });

  it("accepts a syntactically valid domain for DNS-pinned resolution later", () => {
    const result = preflightVlessTcpRequest(domainHeader("Example.COM"), userId);
    expect(result).toMatchObject({
      status: "ready",
      canonicalHost: "example.com",
      addressFamily: "hostname",
      request: {
        host: "example.com",
        port: 443
      }
    });
    if (result.status === "ready") {
      expect(Array.from(result.request.initialPayload)).toEqual([0xca, 0xfe]);
    }
  });

  it("rejects a UUID that does not match the authorized credential", () => {
    const result = preflightVlessTcpRequest(
      header([1, 1, 1, 1]),
      "12345678-1234-5678-9abc-def012345679"
    );
    expect(result).toEqual({
      status: "rejected",
      code: "vless_user_not_authorized"
    });
  });

  it("rejects private destinations before any socket can be opened", () => {
    const result = preflightVlessTcpRequest(header([192, 168, 1, 10]), userId);
    expect(result).toMatchObject({
      status: "rejected",
      code: "destination_not_allowed",
      destinationDecision: {
        allowed: false,
        reason: "non_public_ipv4"
      }
    });
  });

  it("rejects a disallowed port for a domain before DNS resolution", () => {
    const result = preflightVlessTcpRequest(domainHeader("example.com", 8443), userId);
    expect(result).toMatchObject({
      status: "rejected",
      code: "destination_not_allowed",
      destinationDecision: {
        allowed: false,
        reason: "port_not_allowed"
      }
    });
  });

  it("rejects a disallowed port", () => {
    const result = preflightVlessTcpRequest(header([1, 1, 1, 1], 8443), userId);
    expect(result).toMatchObject({
      status: "rejected",
      code: "destination_not_allowed",
      destinationDecision: {
        allowed: false,
        reason: "port_not_allowed"
      }
    });
  });
});
