/**
 * P7 test-only reference SSRF classifier.
 *
 * Intentionally independent of production helpers:
 * - IPv4 encodings → WHATWG `URL` hostname normalization (same path as fetch)
 * - Ranges → Node `net.BlockList` with explicit subnets (separate v4/v6 lists)
 *
 * Do not import expand/NAT64 parsers from `safe-source-url.ts`.
 */
import { isIP, BlockList } from "node:net";

export type Ipv4Octets = readonly [number, number, number, number];

/** Fresh IPv4 BlockList — mirrors the review's explicit subnet set. */
function referenceIpv4BlockList(): BlockList {
  const b = new BlockList();
  b.addSubnet("0.0.0.0", 8, "ipv4");
  b.addSubnet("10.0.0.0", 8, "ipv4");
  b.addSubnet("127.0.0.0", 8, "ipv4");
  b.addSubnet("169.254.0.0", 16, "ipv4");
  b.addSubnet("172.16.0.0", 12, "ipv4");
  b.addSubnet("192.168.0.0", 16, "ipv4");
  b.addSubnet("100.64.0.0", 10, "ipv4");
  return b;
}

/** Fresh IPv6 BlockList — separate from v4 so `::ffff:0:0/96` does not poison v4 checks. */
function referenceIpv6BlockList(): BlockList {
  const b = new BlockList();
  b.addSubnet("::1", 128, "ipv6");
  b.addSubnet("::", 128, "ipv6");
  b.addSubnet("fc00::", 7, "ipv6");
  b.addSubnet("fe80::", 10, "ipv6");
  b.addSubnet("::ffff:0:0", 96, "ipv6");
  b.addSubnet("64:ff9b::", 96, "ipv6");
  b.addSubnet("::ffff:0:0:0", 96, "ipv6");
  b.addSubnet("2002::", 16, "ipv6");
  b.addSubnet("::", 96, "ipv6");
  return b;
}

const REF_V4 = referenceIpv4BlockList();
const REF_V6 = referenceIpv6BlockList();

const BLOCKED_NAMES = new Set(["localhost", "metadata.google.internal", "metadata.google"]);

export function ipv4OctetsPrivate(octets: Ipv4Octets): boolean {
  return REF_V4.check(`${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`, "ipv4");
}

export function dwordToOctets(n: number): Ipv4Octets | null {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

/** Normalize a host the way fetch would see it via WHATWG URL. */
export function referenceUrlNormalizeHost(host: string): string | null {
  try {
    const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    let parsed = new URL(`https://${h}/`).hostname.toLowerCase();
    if (parsed.startsWith("[") && parsed.endsWith("]")) parsed = parsed.slice(1, -1);
    while (parsed.endsWith(".")) parsed = parsed.slice(0, -1);
    return parsed || null;
  } catch {
    return null;
  }
}

/** Reference IP policy after URL normalization (IPv4/IPv6 literals only). */
export function referenceIpBlocked(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  const v = isIP(h);
  if (v === 4) return REF_V4.check(h, "ipv4");
  if (v === 6) return REF_V6.check(h, "ipv6");
  return false;
}

/**
 * Reference: should this hostname be refused for egress?
 * Name rules match production; IP rules use BlockList only on IP literals
 * (never `startsWith("fc")` on ordinary DNS labels).
 */
export function referenceHostnameBlocked(host: string): boolean {
  const normalized = referenceUrlNormalizeHost(host) ?? host.toLowerCase().replace(/^\[|\]$/g, "");
  let h = normalized;
  while (h.endsWith(".")) h = h.slice(0, -1);
  if (!h) return true;
  if (BLOCKED_NAMES.has(h) || h.endsWith(".localhost")) return true;
  if (isIP(h) === 0) return false;
  return referenceIpBlocked(h);
}

/** Production-shaped refuse predicate for differential (parse + IP/name policy). */
export function referenceAssertWouldThrow(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return true;
    return referenceHostnameBlocked(u.hostname);
  } catch {
    return true;
  }
}

/** Build https URL for a host (bracket IPv6). */
export function httpsUrlForHost(host: string): string {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `https://${h}/openapi.json`;
}
