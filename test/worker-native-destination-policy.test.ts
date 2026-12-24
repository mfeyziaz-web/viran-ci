import { describe, expect, it } from "vitest";
import { evaluateTcpDestination } from "../src/providers/worker-native/destination-policy";

describe("TCP destination policy", () => {
  it.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.10.20",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.8",
    "192.0.0.9",
    "192.0.0.10",
    "192.0.0.170",
    "192.0.0.171",
    "192.0.0.255",
    "192.0.2.10",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.2",
    "203.0.113.5",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255"
  ])("rejects non-public IPv4 destination %s", host => {
    expect(evaluateTcpDestination(host, 443)).toEqual({
      allowed: false,
      reason: "non_public_ipv4"
    });
  });

  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "93.184.216.34",
    "192.0.1.1",
    "192.31.196.1",
    "192.52.193.1",
    "192.175.48.1"
  ])("allows public IPv4 literal %s on an allowed port", host => {
    expect(evaluateTcpDestination(host, 443)).toMatchObject({
      allowed: true,
      addressFamily: 4,
      canonicalHost: host,
      port: 443
    });
  });

  it.each([
    "::",
    "::1",
    "::ffff:7f00:1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
    "2001:1::1",
    "2001:2::1",
    "2001:20::1",
    "2001:01ff:ffff:ffff:ffff:ffff:ffff:ffff",
    "64:ff9b::1",
    "64:ff9b:1::1",
    "100::1",
    "100:0:0:1::1",
    "5f00::1",
    "2002::1",
    "3fff::1",
    "3fff:000f::1",
    "3fff:0010::1",
    "2d00::1",
    "2e00::1",
    "3000::1",
    "3800::1",
    "3ffe::1",
    "2001:ffff::1"
  ])("rejects non-global, reserved or specially assigned IPv6 destination %s", host => {
    expect(evaluateTcpDestination(host, 443)).toMatchObject({
      allowed: false,
      reason: "non_global_ipv6"
    });
  });

  it.each([
    "2001:0200::1",
    "2001:0400::1",
    "2001:0600::1",
    "2001:0800::1",
    "2001:0c00::1",
    "2001:0e00::1",
    "2001:1200::1",
    "2001:1400::1",
    "2001:1800::1",
    "2001:1a00::1",
    "2001:1c00::1",
    "2001:2000::1",
    "2001:4000::1",
    "2001:4200::1",
    "2001:4400::1",
    "2001:4600::1",
    "2001:4800::1",
    "2001:4a00::1",
    "2001:4c00::1",
    "2001:5000::1",
    "2001:8000::1",
    "2001:a000::1",
    "2001:b000::1",
    "2003::1",
    "2400::1",
    "2410::1",
    "2600::1",
    "2610::1",
    "2620::1",
    "2630::1",
    "2800::1",
    "2a00::1",
    "2a10::1",
    "2c00::1",
    "2606:4700:4700::1111",
    "2001:4860::1",
    "2001:4860:4860:0:0:0:0:8888",
    "2001:0200::1",
    "2620:4f:8000::1"
  ])("allows allocated global-unicast IPv6 literal %s", host => {
    expect(evaluateTcpDestination(host, 443)).toMatchObject({
      allowed: true,
      addressFamily: 6,
      port: 443
    });
  });

  it.each([
    "example.com",
    "localhost",
    "2130706433",
    "0177.0.0.1",
    "127.1",
    "1.2.3",
    "256.1.1.1",
    "1.2.3.999",
    "2001:::1",
    "2001:db8::1%eth0",
    "[2606:4700:4700::1111]",
    "1:2:3:4:5:6:7:8:9"
  ])("rejects hostname, ambiguous or malformed address %s", host => {
    expect(evaluateTcpDestination(host, 443)).toMatchObject({
      allowed: false
    });
  });

  it.each([0, -1, 25, 53, 22, 8080, 65536, 80.5, Number.NaN])(
    "rejects port %s",
    port => {
      expect(evaluateTcpDestination("1.1.1.1", port)).toMatchObject({
        allowed: false
      });
    }
  );

  it("allows only TCP destination ports 80 and 443", () => {
    expect(evaluateTcpDestination("1.1.1.1", 80).allowed).toBe(true);
    expect(evaluateTcpDestination("1.1.1.1", 443).allowed).toBe(true);
    expect(evaluateTcpDestination("1.1.1.1", 22)).toEqual({
      allowed: false,
      reason: "port_not_allowed"
    });
  });

  it("keeps the IANA 192.0.0.0/24 exceptions blocked by explicit policy", () => {
    for (const host of ["192.0.0.9", "192.0.0.10"]) {
      expect(evaluateTcpDestination(host, 443)).toEqual({
        allowed: false,
        reason: "non_public_ipv4"
      });
    }
  });

  it("keeps the IANA 2001::/23 parent denied despite more-specific exceptions", () => {
    expect(evaluateTcpDestination("2001:1::1", 443).allowed).toBe(false);
    expect(evaluateTcpDestination("2001:0200::1", 443).allowed).toBe(true);
  });

  it("rejects unallocated holes and their edges inside the former broad GUA check", () => {
    for (const host of [
      "2cff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2d00::",
      "2dff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2e00::",
      "2fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "3000::",
      "37ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "3800::",
      "3bff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "3ffe:ffff:ffff:ffff:ffff:ffff:ffff:ffff"
    ]) {
      expect(evaluateTcpDestination(host, 443).allowed).toBe(false);
    }
  });

  it("rejects IANA-reserved 3fff space, including addresses beyond documentation /20", () => {
    expect(evaluateTcpDestination("3fff:000f::1", 443).allowed).toBe(false);
    expect(evaluateTcpDestination("3fff:0010::1", 443).allowed).toBe(false);
  });

  it("rejects hostnames because resolver validation is not implemented", () => {
    expect(evaluateTcpDestination("example.com", 443)).toEqual({
      allowed: false,
      reason: "hostname_not_supported"
    });
  });
});


function ipv6ToBigInt(address: string): bigint {
  const [leftText = "", rightText = ""] = address.split("::");
  const left = leftText ? leftText.split(":") : [];
  const right = rightText ? rightText.split(":") : [];
  const missing = 8 - left.length - right.length;
  const groups = address.includes("::")
    ? [...left, ...Array.from({ length: missing }, () => "0"), ...right]
    : left;

  if (groups.length !== 8 || missing < 0) {
    throw new Error(`Invalid test IPv6 literal: ${address}`);
  }

  return groups.reduce(
    (value, group) => (value << 16n) | BigInt(`0x${group || "0"}`),
    0n
  );
}

function bigIntToIpv6(value: bigint): string {
  return Array.from({ length: 8 }, (_, index) => {
    const shift = BigInt((7 - index) * 16);
    return ((value >> shift) & 0xffffn).toString(16);
  }).join(":");
}

describe("IANA IPv4 Special-Purpose registry coverage", () => {
  it.each([
    ["0.0.0.0", false],
    ["0.0.0.1", false],
    ["10.0.0.1", false],
    ["100.64.0.1", false],
    ["127.0.0.1", false],
    ["169.254.0.1", false],
    ["172.16.0.1", false],
    ["192.0.0.1", false],
    ["192.0.0.8", false],
    ["192.0.0.9", false],
    ["192.0.0.10", false],
    ["192.0.0.170", false],
    ["192.0.0.171", false],
    ["192.0.2.1", false],
    ["192.31.196.1", true],
    ["192.52.193.1", true],
    ["192.88.99.1", false],
    ["192.88.99.2", false],
    ["192.168.0.1", false],
    ["192.175.48.1", true],
    ["198.18.0.1", false],
    ["198.51.100.1", false],
    ["203.0.113.1", false],
    ["240.0.0.1", false],
    ["255.255.255.255", false]
  ])("applies the reviewed IANA registry policy to %s", (host, expectedAllowed) => {
    expect(evaluateTcpDestination(host, 443).allowed).toBe(expectedAllowed);
  });
});

describe("IPv6 allocated-prefix boundaries", () => {
  it.each([
    ["2001:200::", 23],
    ["2001:400::", 23],
    ["2001:600::", 23],
    ["2001:800::", 22],
    ["2001:c00::", 23],
    ["2001:e00::", 23],
    ["2001:1200::", 23],
    ["2001:1400::", 22],
    ["2001:1800::", 23],
    ["2001:1a00::", 23],
    ["2001:1c00::", 22],
    ["2001:2000::", 19],
    ["2001:4000::", 23],
    ["2001:4200::", 23],
    ["2001:4400::", 23],
    ["2001:4600::", 23],
    ["2001:4800::", 23],
    ["2001:4a00::", 23],
    ["2001:4c00::", 23],
    ["2001:5000::", 20],
    ["2001:8000::", 19],
    ["2001:a000::", 20],
    ["2001:b000::", 20],
    ["2003::", 18],
    ["2400::", 12],
    ["2410::", 12],
    ["2600::", 12],
    ["2610::", 23],
    ["2620::", 23],
    ["2630::", 12],
    ["2800::", 12],
    ["2a00::", 12],
    ["2a10::", 12],
    ["2c00::", 12]
  ])("allows the first and last address of allocated prefix %s/%i", (network, prefix) => {
    const first = ipv6ToBigInt(network);
    const hostBits = 128 - prefix;
    const last = first | ((1n << BigInt(hostBits)) - 1n);

    for (const address of [first, last]) {
      expect(evaluateTcpDestination(bigIntToIpv6(address), 443)).toMatchObject({
        allowed: true,
        addressFamily: 6,
        port: 443
      });
    }
  });
});

function ipv4ToNumber(address: string): number {
  return address.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function numberToIpv4(value: number): string {
  return [
    Math.floor(value / 16777216) % 256,
    Math.floor(value / 65536) % 256,
    Math.floor(value / 256) % 256,
    value % 256
  ].join(".");
}

describe("IPv4 denied-prefix boundaries", () => {
  it.each([
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4]
  ])("rejects first and last addresses of denied IPv4 prefix %s/%i", (network, prefix) => {
    const first = ipv4ToNumber(network);
    const last = first + 2 ** (32 - prefix) - 1;

    for (const address of [first, last]) {
      expect(evaluateTcpDestination(numberToIpv4(address), 443)).toEqual({
        allowed: false,
        reason: "non_public_ipv4"
      });
    }
  });

  it.each([
    "1.0.0.0",
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "191.255.255.255",
    "192.0.1.0",
    "192.0.3.0",
    "192.88.98.255",
    "192.88.100.0",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "198.51.99.255",
    "198.51.101.0",
    "203.0.112.255",
    "203.0.114.0",
    "223.255.255.255"
  ])("does not overblock public IPv4 boundary neighbor %s", host => {
    expect(evaluateTcpDestination(host, 443)).toMatchObject({
      allowed: true,
      addressFamily: 4,
      canonicalHost: host,
      port: 443
    });
  });
});


describe("strict IP literal parser edge cases", () => {
  it.each([
    "01.2.3.4",
    "1.02.3.4",
    "+1.2.3.4",
    "-1.2.3.4",
    " 1.2.3.4",
    "1.2.3.4 ",
    "1..2.3.4",
    "1.2.3.4.5",
    "1.2.3",
    "1.2.3.256",
    "0x7f.0.0.1",
    "0177.0.0.1",
    "2130706433",
    "0x7f000001",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
    "1::2::3",
    ":::",
    "1:::2",
    ":1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:",
    "1:2:3:4:5:6:7:8::",
    "::ffff:192.0.2.1",
    "::ffff:0:192.0.2.1",
    "fe80::1%eth0",
    "[2001:4860::1]",
    "2001:4860::1]"
  ])("rejects ambiguous or malformed IP literal %s", host => {
    expect(evaluateTcpDestination(host, 443).allowed).toBe(false);
  });

  it("accepts valid compressed and uppercase IPv6 forms and returns expanded lowercase groups", () => {
    expect(evaluateTcpDestination("2606:4700:4700::1111", 443)).toMatchObject({
      allowed: true,
      addressFamily: 6,
      canonicalHost: "2606:4700:4700:0:0:0:0:1111",
      port: 443
    });
    expect(evaluateTcpDestination("2606:4700:4700:0:0:0:0:ABCD", 443)).toMatchObject({
      allowed: true,
      addressFamily: 6,
      canonicalHost: "2606:4700:4700:0:0:0:0:abcd",
      port: 443
    });
  });

  it.each(["", "x".repeat(46), "2001:".repeat(10)])(
    "rejects empty or overlong host input (%s)",
    host => {
      expect(evaluateTcpDestination(host, 443)).toMatchObject({
        allowed: false,
        reason: "invalid_host"
      });
    }
  );

  it("rejects non-string host values at runtime", () => {
    expect(evaluateTcpDestination(null as unknown as string, 443)).toEqual({
      allowed: false,
      reason: "invalid_host"
    });
    expect(evaluateTcpDestination(123 as unknown as string, 443)).toEqual({
      allowed: false,
      reason: "invalid_host"
    });
  });

  it("rejects all ports except 80 and 443 for both address families", () => {
    for (const host of ["1.1.1.1", "2606:4700:4700::1111"]) {
      for (const port of [1, 21, 22, 25, 53, 110, 143, 445, 8080, 8443, 65535]) {
        expect(evaluateTcpDestination(host, port)).toEqual({
          allowed: false,
          reason: "port_not_allowed"
        });
      }
      expect(evaluateTcpDestination(host, 80).allowed).toBe(true);
      expect(evaluateTcpDestination(host, 443).allowed).toBe(true);
    }
  });
});

describe("IANA IPv6 Special-Purpose registry coverage", () => {
  // Registry snapshot: IANA IPv6 Special-Purpose Address Space, updated 2025-10-09.
  it.each([
    ["::1", false],
    ["::", false],
    ["::ffff:0:0", false],
    ["64:ff9b::1", false],
    ["64:ff9b:1::1", false],
    ["100::1", false],
    ["100:0:0:1::1", false],
    ["2001::1", false],
    ["2001:1::1", false],
    ["2001:1::2", false],
    ["2001:1::3", false],
    ["2001:2::1", false],
    ["2001:3::1", false],
    ["2001:4:112::1", false],
    ["2001:10::1", false],
    ["2001:20::1", false],
    ["2001:30::1", false],
    ["2001:db8::1", false],
    ["2002::1", false],
    ["2620:4f:8000::1", true],
    ["3fff::1", false],
    ["5f00::1", false],
    ["fc00::1", false],
    ["fe80::1", false]
  ])("applies the reviewed IANA IPv6 special-purpose policy to %s", (host, expectedAllowed) => {
    expect(evaluateTcpDestination(host, 443).allowed).toBe(expectedAllowed);
  });
});
