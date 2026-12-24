import { describe, expect, it } from "vitest";
import {
  parseVlessTcpRequest,
  vlessUserIdMatches
} from "../src/providers/worker-native/vless";

const userIdBytes = Uint8Array.from([
  0x12, 0x34, 0x56, 0x78, 0x12, 0x34, 0x56, 0x78,
  0x9a, 0xbc, 0xde, 0xf0, 0x12, 0x34, 0x56, 0x78
]);

function tcpHeader(addressType: number, address: number[], payload: number[] = []): Uint8Array {
  return Uint8Array.from([
    0x00, ...userIdBytes, 0x00, 0x01, 0x01, 0xbb,
    addressType, ...address, ...payload
  ]);
}

describe("VIRAN Worker-native VLESS TCP request parser", () => {
  it("parses IPv4 and preserves payload bytes after the header", () => {
    const result = parseVlessTcpRequest(tcpHeader(0x01, [1, 1, 1, 1], [0xde, 0xad]));
    expect(result.status).toBe("parsed");
    if (result.status !== "parsed") return;
    expect(result.request).toMatchObject({
      userId: "12345678-1234-5678-9abc-def012345678",
      command: "tcp",
      host: "1.1.1.1",
      port: 443,
      headerLength: 26
    });
    expect(Array.from(result.request.initialPayload)).toEqual([0xde, 0xad]);
  });

  it("parses domain and IPv6 destinations", () => {
    const domain = new TextEncoder().encode("example.com");
    const domainResult = parseVlessTcpRequest(tcpHeader(0x02, [domain.length, ...domain]));
    expect(domainResult.status).toBe("parsed");
    if (domainResult.status === "parsed") expect(domainResult.request.host).toBe("example.com");

    const ipv6Result = parseVlessTcpRequest(tcpHeader(0x03, [
      0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 1
    ]));
    expect(ipv6Result.status).toBe("parsed");
    if (ipv6Result.status === "parsed") {
      expect(ipv6Result.request.host).toBe("2001:db8:0:0:0:0:0:1");
    }
  });

  it("supports fragmented headers without treating partial data as malformed", () => {
    const complete = tcpHeader(0x01, [8, 8, 8, 8]);
    expect(parseVlessTcpRequest(complete.subarray(0, 10))).toEqual({ status: "incomplete" });
    expect(parseVlessTcpRequest(complete.subarray(0, 22))).toEqual({ status: "incomplete" });
    expect(parseVlessTcpRequest(complete)).toMatchObject({ status: "parsed" });
  });

  it("rejects UDP, unknown commands, addons and unsupported address types", () => {
    const udp = tcpHeader(0x01, [1, 1, 1, 1]);
    udp[18] = 0x02;
    expect(parseVlessTcpRequest(udp)).toEqual({ status: "rejected", code: "udp_not_supported" });

    const mux = tcpHeader(0x01, [1, 1, 1, 1]);
    mux[18] = 0x03;
    expect(parseVlessTcpRequest(mux)).toEqual({ status: "rejected", code: "unsupported_vless_command" });

    const addons = tcpHeader(0x01, [1, 1, 1, 1]);
    addons[17] = 1;
    expect(parseVlessTcpRequest(addons)).toEqual({ status: "rejected", code: "unsupported_vless_addons" });

    // Unsupported addon bodies are rejected as soon as the length byte is known;
    // the parser must not wait for or buffer an addon body it will never support.
    const fragmentedAddons = addons.slice(0, 18);
    fragmentedAddons[17] = 255;
    expect(parseVlessTcpRequest(fragmentedAddons)).toEqual({
      status: "rejected",
      code: "unsupported_vless_addons"
    });

    const address = tcpHeader(0x04, [1, 1, 1, 1]);
    expect(parseVlessTcpRequest(address)).toEqual({ status: "rejected", code: "unsupported_address_type" });
  });

  it("rejects invalid versions, ports, and hostnames", () => {
    const version = tcpHeader(0x01, [1, 1, 1, 1]);
    version[0] = 1;
    expect(parseVlessTcpRequest(version)).toEqual({ status: "rejected", code: "unsupported_vless_version" });

    const port = tcpHeader(0x01, [1, 1, 1, 1]);
    port[19] = 0;
    port[20] = 0;
    expect(parseVlessTcpRequest(port)).toEqual({ status: "rejected", code: "invalid_destination_port" });

    const badDomain = new TextEncoder().encode("bad..example");
    expect(parseVlessTcpRequest(tcpHeader(0x02, [badDomain.length, ...badDomain])))
      .toEqual({ status: "rejected", code: "invalid_destination_host" });
  });

  it("returns incomplete for every truncated prefix of a valid IPv4 header", () => {
    const complete = tcpHeader(0x01, [8, 8, 4, 4], [0xaa, 0xbb]);
    for (let length = 0; length < 26; length += 1) {
      expect(parseVlessTcpRequest(complete.subarray(0, length))).toEqual({
        status: "incomplete"
      });
    }
  });

  it("compares UUIDs in fixed time and accepts dashed or compact notation", () => {
    const dashed = "12345678-1234-5678-9abc-def012345678";
    expect(vlessUserIdMatches(dashed, "12345678123456789abcdef012345678")).toBe(true);
    expect(vlessUserIdMatches(dashed, "12345678-1234-5678-9abc-def012345679")).toBe(false);
    expect(vlessUserIdMatches(dashed, "invalid")).toBe(false);
    expect(vlessUserIdMatches(dashed, "1234567-81234-5678-9abc-def012345678")).toBe(false);
    expect(vlessUserIdMatches(dashed, "12345678--1234-5678-9abc-def012345678")).toBe(false);
    expect(vlessUserIdMatches(dashed, "123456781234-56789abcdef012345678")).toBe(false);
  });
});
