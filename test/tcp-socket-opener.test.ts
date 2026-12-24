import { describe, expect, it, vi } from "vitest";
import {
  openPolicyCheckedTcpSocket,
  type TcpConnect,
  type TcpSocketLike
} from "../src/providers/worker-native/tcp-socket-opener";
import type { TcpDnsResolver } from "../src/providers/worker-native/dns-destination-resolver";

function createSocket(opened: Promise<unknown> = Promise.resolve()) {
  let closed = false;
  const socket: TcpSocketLike = {
    readable: new ReadableStream<Uint8Array>(),
    writable: new WritableStream<Uint8Array>(),
    opened,
    close() {
      closed = true;
    }
  };
  return {
    socket,
    get closed() {
      return closed;
    }
  };
}

function noDataError() {
  return Object.assign(new Error("ENODATA"), { code: "ENODATA" });
}

describe("openPolicyCheckedTcpSocket", () => {
  it("rejects private destinations before invoking the connector", async () => {
    const connect = vi.fn<TcpConnect>();
    const result = await openPolicyCheckedTcpSocket("192.168.1.10", 443, connect);
    expect(result).toMatchObject({
      allowed: false,
      decision: { reason: "non_public_ipv4" }
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it("rejects hostnames when no resolver is supplied", async () => {
    const connect = vi.fn<TcpConnect>();
    const result = await openPolicyCheckedTcpSocket("example.com", 443, connect);
    expect(result).toMatchObject({
      allowed: false,
      decision: { reason: "hostname_not_supported" }
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it("resolves and connects only to a validated numeric IP", async () => {
    const { socket } = createSocket();
    const connect = vi.fn<TcpConnect>().mockReturnValue(socket);
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8"]),
      resolve6: vi.fn().mockRejectedValue(noDataError())
    };
    const result = await openPolicyCheckedTcpSocket("Example.com", 443, connect, resolver);
    expect(connect).toHaveBeenCalledWith(
      { hostname: "8.8.8.8", port: 443 },
      { secureTransport: "off", allowHalfOpen: false }
    );
    expect(result).toMatchObject({
      allowed: true,
      destination: { canonicalHost: "8.8.8.8", addressFamily: 4 }
    });
  });

  it("never dials if any DNS answer is unsafe", async () => {
    const connect = vi.fn<TcpConnect>();
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8"]),
      resolve6: vi.fn().mockResolvedValue(["::1"])
    };
    const result = await openPolicyCheckedTcpSocket("example.com", 443, connect, resolver);
    expect(result).toEqual({
      allowed: false,
      decision: { allowed: false, reason: "unsafe_dns_answer" }
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it("closes a failed candidate and tries the next validated address", async () => {
    const failed = createSocket(Promise.reject(new Error("first_failed")));
    const succeeded = createSocket();
    const connect = vi.fn<TcpConnect>()
      .mockReturnValueOnce(failed.socket)
      .mockReturnValueOnce(succeeded.socket);
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockResolvedValue(["8.8.8.8", "1.1.1.1"]),
      resolve6: vi.fn().mockRejectedValue(noDataError())
    };
    const result = await openPolicyCheckedTcpSocket("example.com", 443, connect, resolver);
    expect(failed.closed).toBe(true);
    expect(connect).toHaveBeenNthCalledWith(
      1,
      { hostname: "8.8.8.8", port: 443 },
      { secureTransport: "off", allowHalfOpen: false }
    );
    expect(connect).toHaveBeenNthCalledWith(
      2,
      { hostname: "1.1.1.1", port: 443 },
      { secureTransport: "off", allowHalfOpen: false }
    );
    expect(result).toMatchObject({
      allowed: true,
      destination: { canonicalHost: "1.1.1.1" }
    });
  });

  it("does not dial when DNS resolution fails", async () => {
    const connect = vi.fn<TcpConnect>();
    const resolver: TcpDnsResolver = {
      resolve4: vi.fn().mockRejectedValue(new Error("timeout")),
      resolve6: vi.fn().mockRejectedValue(noDataError())
    };
    const result = await openPolicyCheckedTcpSocket("example.com", 443, connect, resolver);
    expect(result).toEqual({
      allowed: false,
      decision: { allowed: false, reason: "dns_resolution_failed" }
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ["0.0.0.0", 443], ["10.1.2.3", 443], ["100.64.0.1", 443],
    ["127.0.0.1", 443], ["169.254.1.1", 443], ["172.16.0.1", 443],
    ["192.168.1.10", 443], ["192.0.2.1", 443], ["198.18.0.1", 443],
    ["224.0.0.1", 443], ["240.0.0.1", 443], ["255.255.255.255", 443],
    ["::", 443], ["::1", 443], ["::ffff:7f00:1", 443], ["fc00::1", 443],
    ["fe80::1", 443], ["ff02::1", 443], ["2001:db8::1", 443],
    ["2001:1::1", 443], ["2002::1", 443], ["3fff::1", 443],
    ["5f00::1", 443], ["8.8.8.8", 22], ["example.com", 443], ["2130706433", 443]
  ] as const)(
    "never invokes the connector for denied destination %s:%i",
    async (host, port) => {
      const connect = vi.fn<TcpConnect>();
      const result = await openPolicyCheckedTcpSocket(host, port, connect);
      expect(result.allowed).toBe(false);
      expect(connect).not.toHaveBeenCalled();
    }
  );

  it("passes the canonical policy-approved IP and explicit socket options", async () => {
    const { socket } = createSocket();
    const connect = vi.fn<TcpConnect>().mockReturnValue(socket);
    const result = await openPolicyCheckedTcpSocket("8.8.8.8", 443, connect);
    expect(connect).toHaveBeenCalledWith(
      { hostname: "8.8.8.8", port: 443 },
      { secureTransport: "off", allowHalfOpen: false }
    );
    expect(result).toMatchObject({
      allowed: true,
      destination: {
        addressFamily: 4,
        canonicalHost: "8.8.8.8",
        port: 443
      },
      socket
    });
  });

  it("waits for the socket opened promise before returning success", async () => {
    let resolveOpened!: () => void;
    const opened = new Promise<void>(resolve => { resolveOpened = resolve; });
    const { socket } = createSocket(opened);
    const connect = vi.fn<TcpConnect>().mockReturnValue(socket);
    let settled = false;
    const pending = openPolicyCheckedTcpSocket("1.1.1.1", 80, connect).then(result => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    resolveOpened();
    const result = await pending;
    expect(result.allowed).toBe(true);
    expect(settled).toBe(true);
  });

  it("closes the socket and rethrows when opening fails", async () => {
    const failure = new Error("tcp_open_failed");
    const fake = createSocket(Promise.reject(failure));
    const connect = vi.fn<TcpConnect>().mockReturnValue(fake.socket);
    await expect(openPolicyCheckedTcpSocket("1.1.1.1", 443, connect)).rejects.toBe(failure);
    expect(fake.closed).toBe(true);
  });
});
