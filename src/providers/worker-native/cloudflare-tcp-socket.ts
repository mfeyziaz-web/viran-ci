import { connect } from "cloudflare:sockets";
import {
  openPolicyCheckedTcpSocket,
  type TcpSocketOpenResult
} from "./tcp-socket-opener";
import { cloudflareTcpDnsResolver } from "./cloudflare-dns-resolver";

/**
 * Cloudflare Workers adapter for policy-checked outbound TCP.
 * DNS results are validated as a complete set and the connector receives
 * only the selected numeric IP, never the untrusted hostname.
 *
 * Call only after request authentication and VLESS parsing. This module
 * does not register an HTTP route or activate the data plane.
 */
export function openCloudflareTcpSocket(
  host: string,
  port: number
): Promise<TcpSocketOpenResult> {
  return openPolicyCheckedTcpSocket(
    host,
    port,
    (address, options) => connect(address, options),
    cloudflareTcpDnsResolver
  );
}
