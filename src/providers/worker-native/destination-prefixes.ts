/**
 * Checked-in destination prefix snapshots for VIRAN.
 *
 * Sources:
 * - IPv6 Global Unicast Address Space (snapshot 2025-10-10)
 * - IPv4/IPv6 Special-Purpose Address Registries (snapshot 2025-10-09)
 *
 * These are static, reviewed policy inputs. Runtime code must never fetch
 * IANA or any other registry over the network.
 *
 * Conservative policy decisions:
 * - IPv4 192.0.0.0/24 is denied as a whole, including globally-reachable
 *   192.0.0.9/32 and 192.0.0.10/32.
 * - IPv6 2001::/23 is excluded from the allowlist as a whole, despite
 *   more-specific allocations/exceptions within that partially allocated
 *   IANA block.
 * - 3fff::/16 remains in the deny list as defense in depth. The current
 *   GUA allowlist already rejects all IANA-reserved 3fff:: space, so this
 *   entry does not widen effective rejection today.
 * - 2002::/16 (6to4) is present in IANA's allocation table but deliberately
 *   omitted from the eligible GUA allowlist.
 */

export type Ipv4DenyRange = readonly [base: number, prefix: number];
export type Ipv6DenyRange = readonly [
  base: readonly number[],
  prefix: number
];

export const IANA_SPECIAL_REGISTRY_SNAPSHOT_DATE = "2025-10-09";
export const IANA_IPV6_GUA_ASSIGNMENTS_SNAPSHOT_DATE = "2025-10-10";

/**
 * IPv4 deny ranges. The multicast and reserved blocks are additionally
 * denied under the general IPv4 destination policy (RFC 1112 and related
 * assignments), even though they are not all rows in the special-purpose
 * registry.
 */
export const IPV4_DENY_RANGES: readonly Ipv4DenyRange[] = [
  [0x00000000, 8],   // 0.0.0.0/8 — this network / unspecified
  [0x0a000000, 8],   // 10.0.0.0/8 — private use
  [0x64400000, 10],  // 100.64.0.0/10 — shared address space / CGNAT
  [0x7f000000, 8],   // 127.0.0.0/8 — loopback
  [0xa9fe0000, 16],  // 169.254.0.0/16 — link-local
  [0xac100000, 12],  // 172.16.0.0/12 — private use
  [0xc0000000, 24],  // 192.0.0.0/24 — IETF protocol assignments; conservative whole-block deny
  [0xc0000200, 24],  // 192.0.2.0/24 — documentation
  [0xc0586300, 24],  // 192.88.99.0/24 — deprecated 6to4 relay block; conservative deny
  [0xc0a80000, 16],  // 192.168.0.0/16 — private use
  [0xc6120000, 15],  // 198.18.0.0/15 — benchmarking
  [0xc6336400, 24],  // 198.51.100.0/24 — documentation
  [0xcb007100, 24],  // 203.0.113.0/24 — documentation
  [0xe0000000, 4],   // 224.0.0.0/4 — multicast
  [0xf0000000, 4]    // 240.0.0.0/4 — reserved and limited broadcast
];

/**
 * IPv6 prefixes explicitly present as ALLOCATED in IANA's Global Unicast
 * Address Space table. This is an eligibility allowlist, not proof that
 * every address in a delegated aggregate is currently assigned to an end
 * network. Unlisted space inside 2000::/3 is reserved by IANA and rejected.
 *
 * Deliberate exclusions:
 * - 2001::/23: partially allocated IANA protocol space; whole parent denied
 *   by VIRAN policy, including more-specific exceptions.
 * - 2002::/16: 6to4 transition prefix, despite ALLOCATED status.
 * - All RESERVED rows (including 2d00::/8 through 3fff::/20).
 *
 * Snapshot: 2025-10-10.
 */
export const IPV6_ALLOCATED_GUA_RANGES: readonly Ipv6DenyRange[] = [
  [[0x2001, 0x0200, 0, 0, 0, 0, 0, 0], 23], // 2001:200::/23 — APNIC
  [[0x2001, 0x0400, 0, 0, 0, 0, 0, 0], 23], // 2001:400::/23 — ARIN
  [[0x2001, 0x0600, 0, 0, 0, 0, 0, 0], 23], // 2001:600::/23 — RIPE NCC
  [[0x2001, 0x0800, 0, 0, 0, 0, 0, 0], 22], // 2001:800::/22 — RIPE NCC
  [[0x2001, 0x0c00, 0, 0, 0, 0, 0, 0], 23], // 2001:c00::/23 — APNIC
  [[0x2001, 0x0e00, 0, 0, 0, 0, 0, 0], 23], // 2001:e00::/23 — APNIC
  [[0x2001, 0x1200, 0, 0, 0, 0, 0, 0], 23], // 2001:1200::/23 — LACNIC
  [[0x2001, 0x1400, 0, 0, 0, 0, 0, 0], 22], // 2001:1400::/22 — RIPE NCC
  [[0x2001, 0x1800, 0, 0, 0, 0, 0, 0], 23], // 2001:1800::/23 — ARIN
  [[0x2001, 0x1a00, 0, 0, 0, 0, 0, 0], 23], // 2001:1a00::/23 — RIPE NCC
  [[0x2001, 0x1c00, 0, 0, 0, 0, 0, 0], 22], // 2001:1c00::/22 — RIPE NCC
  [[0x2001, 0x2000, 0, 0, 0, 0, 0, 0], 19], // 2001:2000::/19 — RIPE NCC
  [[0x2001, 0x4000, 0, 0, 0, 0, 0, 0], 23], // 2001:4000::/23 — RIPE NCC
  [[0x2001, 0x4200, 0, 0, 0, 0, 0, 0], 23], // 2001:4200::/23 — AFRINIC
  [[0x2001, 0x4400, 0, 0, 0, 0, 0, 0], 23], // 2001:4400::/23 — APNIC
  [[0x2001, 0x4600, 0, 0, 0, 0, 0, 0], 23], // 2001:4600::/23 — RIPE NCC
  [[0x2001, 0x4800, 0, 0, 0, 0, 0, 0], 23], // 2001:4800::/23 — ARIN
  [[0x2001, 0x4a00, 0, 0, 0, 0, 0, 0], 23], // 2001:4a00::/23 — RIPE NCC
  [[0x2001, 0x4c00, 0, 0, 0, 0, 0, 0], 23], // 2001:4c00::/23 — RIPE NCC
  [[0x2001, 0x5000, 0, 0, 0, 0, 0, 0], 20], // 2001:5000::/20 — RIPE NCC
  [[0x2001, 0x8000, 0, 0, 0, 0, 0, 0], 19], // 2001:8000::/19 — APNIC
  [[0x2001, 0xa000, 0, 0, 0, 0, 0, 0], 20], // 2001:a000::/20 — APNIC
  [[0x2001, 0xb000, 0, 0, 0, 0, 0, 0], 20], // 2001:b000::/20 — APNIC
  [[0x2003, 0x0000, 0, 0, 0, 0, 0, 0], 18], // 2003::/18 — RIPE NCC
  [[0x2400, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2400::/12 — APNIC
  [[0x2410, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2410::/12 — APNIC
  [[0x2600, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2600::/12 — ARIN
  [[0x2610, 0x0000, 0, 0, 0, 0, 0, 0], 23], // 2610::/23 — ARIN
  [[0x2620, 0x0000, 0, 0, 0, 0, 0, 0], 23], // 2620::/23 — ARIN
  [[0x2630, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2630::/12 — ARIN
  [[0x2800, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2800::/12 — LACNIC
  [[0x2a00, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2a00::/12 — RIPE NCC
  [[0x2a10, 0x0000, 0, 0, 0, 0, 0, 0], 12], // 2a10::/12 — RIPE NCC
  [[0x2c00, 0x0000, 0, 0, 0, 0, 0, 0], 12]  // 2c00::/12 — AFRINIC
];

/**
 * Additional IPv6 exclusions inside otherwise eligible allocated prefixes.
 * Special-purpose properties are not synonymous: VIRAN's policy deliberately
 * denies the following prefixes even where individual IANA fields differ.
 */
export const IPV6_DENY_RANGES: readonly Ipv6DenyRange[] = [
  [[0x2001, 0x0000, 0, 0, 0, 0, 0, 0], 23], // 2001::/23 — policy excludes the partially allocated parent
  [[0x2001, 0x0db8, 0, 0, 0, 0, 0, 0], 32], // 2001:db8::/32 — documentation
  [[0x2002, 0, 0, 0, 0, 0, 0, 0], 16],     // 2002::/16 — 6to4 transition
  [[0x3fff, 0, 0, 0, 0, 0, 0, 0], 16],     // 3fff::/16 — redundant under current GUA allowlist; defense in depth
  [[0x5f00, 0, 0, 0, 0, 0, 0, 0], 16],     // 5f00::/16 — SRv6 SIDs
  [[0xfc00, 0, 0, 0, 0, 0, 0, 0], 7],      // fc00::/7 — unique-local
  [[0xfe80, 0, 0, 0, 0, 0, 0, 0], 10]      // fe80::/10 — link-local
];
