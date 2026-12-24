import { describe, expect, it, vi } from "vitest";
import {
  resolvePolicyCheckedTcpDestination,
  type TcpDnsResolver
} from "../src/providers/worker-native/dns-destination-resolver";

function dnsError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

describe("resolvePolicyCheckedTcpDestination", () => {
  it("validates A and AAAA records and returns pinned numeric addresses", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8", "1.1.1.1"]),
      resolve6: vi.fn().mockResolvedValue(["2606:4700:4700::1111"])
    };

    const result = await resolvePolicyCheckedTcpDestination(
      "Example.COM",
      443,
      resolver
    );

    expect(resolver.resolve4).toHaveBeenCalledWith("example.com");
    expect(resolver.resolve6).toHaveBeenCalledWith("example.com");
    expect(result).toEqual({
      allowed: true,
      hostname: "example.com",
      addresses: [
        { address: "8.8.8.8", addressFamily: 4, port: 443 },
        { address: "1.1.1.1", addressFamily: 4, port: 443 },
        {
          address: "2606:4700:4700:0:0:0:0:1111",
          addressFamily: 6,
          port: 443
        }
      ]
    });
  });

  it("allows ENODATA for one family when the other family has public records", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["1.1.1.1"]),
      resolve6: vi.fn().mockRejectedValue(dnsError("ENODATA"))
    };

    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 443, resolver)
    ).resolves.toMatchObject({
      allowed: true,
      addresses: [{ address: "1.1.1.1", addressFamily: 4, port: 443 }]
    });
  });

  it("rejects the entire answer set when any A or AAAA record is unsafe", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8", "127.0.0.1"]),
      resolve6: vi.fn().mockRejectedValue(dnsError("ENODATA"))
    };

    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 443, resolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "unsafe_dns_answer"
    });
  });

  it("fails closed when either DNS query fails for a reason other than ENODATA", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["1.1.1.1"]),
      resolve6: vi.fn().mockRejectedValue(dnsError("ETIMEOUT"))
    };

    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 443, resolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "dns_resolution_failed"
    });
  });

  it("rejects a name when both address families have no records", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockRejectedValue(dnsError("ENODATA")),
      resolve6: vi.fn().mockRejectedValue(dnsError("ENODATA"))
    };

    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 443, resolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "dns_no_records"
    });
  });

  it("deduplicates equivalent numeric addresses", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8", "8.8.8.8"]),
      resolve6: vi.fn().mockRejectedValue(dnsError("ENODATA"))
    };

    const result = await resolvePolicyCheckedTcpDestination(
      "example.com",
      80,
      resolver
    );

    expect(result).toMatchObject({
      allowed: true,
      addresses: [{ address: "8.8.8.8", addressFamily: 4, port: 80 }]
    });
    if (result.allowed) expect(result.addresses).toHaveLength(1);
  });

  it("rejects invalid hostnames and ports without issuing DNS queries", async () => {
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8"]),
      resolve6: vi.fn().mockRejectedValue(dnsError("ENODATA"))
    };

    await expect(
      resolvePolicyCheckedTcpDestination("localhost.", 443, resolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "invalid_hostname"
    });
    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 8443, resolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "port_not_allowed"
    });

    expect(resolver.resolve4).not.toHaveBeenCalled();
    expect(resolver.resolve6).not.toHaveBeenCalled();
  });

  it("rejects an empty DNS record set and malformed returned addresses", async () => {
    const emptyResolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue([]),
      resolve6: vi.fn().mockResolvedValue([])
    };
    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 443, emptyResolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "dns_no_records"
    });

    const malformedResolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["not-an-ip"]),
      resolve6: vi.fn().mockRejectedValue(dnsError("ENODATA"))
    };
    await expect(
      resolvePolicyCheckedTcpDestination("example.com", 443, malformedResolver)
    ).resolves.toEqual({
      allowed: false,
      reason: "unsafe_dns_answer"
    });
  });
});
