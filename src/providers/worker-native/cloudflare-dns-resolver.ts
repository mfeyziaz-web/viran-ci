import * as dns from "node:dns";
import type { TcpDnsResolver } from "./dns-destination-resolver";

/**
 * Workers' node:dns implementation resolves through Cloudflare DNS-over-HTTPS.
 * Each DNS lookup consumes a Worker subrequest; callers must keep lookups
 * bounded and must connect only to the validated numeric address returned.
 */
export const cloudflareTcpDnsResolver: TcpDnsResolver = {
  resolve4(hostname) {
    return dns.promises.resolve4(hostname);
  },
  resolve6(hostname) {
    return dns.promises.resolve6(hostname);
  }
};
