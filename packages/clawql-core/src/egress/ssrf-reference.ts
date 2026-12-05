/**
 * P7 test-only reference SSRF classifier (decode encodings → octet policy).
 * Kept out of production so differential tests can catch classifier drift/gaps.
 */
import { isIP } from "node:net";

export type Ipv4Octets = readonly [number, number, number, number];

const PRIVATE_OCTET_RANGES: ReadonlyArray<(o: Ipv4Octets) => boolean> = [
  ([a]) => a === 0,
  ([a]) => a === 10,
  ([a]) => a === 127,
  ([a, b]) => a === 169 && b === 254,
  ([a, b]) => a === 172 && b >= 16 && b <= 31,
  ([a, b]) => a === 192 && b === 168,
  ([a, b]) => a === 100 && b >= 64 && b <= 127,
];

export function ipv4OctetsPrivate(octets: Ipv4Octets): boolean {
  return PRIVATE_OCTET_RANGES.some((fn) => fn(octets));
}

export function dwordToOctets(n: number): Ipv4Octets | null {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) return null;
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

/** Decode a hostname that may use decimal/hex/octal/short/mapped/NAT64 forms. */
export function referenceDecodeToIpv4(host: string): Ipv4Octets | null {
  let h = host.toLowerCase().replace(/^\[|\]$/g, "");
  while (h.endsWith(".")) h = h.slice(0, -1);

  if (h.startsWith("::ffff:")) {
    const rest = h.slice("::ffff:".length);
    if (isIP(rest) === 4) {
      const p = rest.split(".").map((x) => Number.parseInt(x, 10));
      if (p.length === 4) return [p[0]!, p[1]!, p[2]!, p[3]!];
    }
    const hexParts = rest.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16);
      const lo = Number.parseInt(hexParts[1]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
      }
    }
  }

  if (h.startsWith("64:ff9b:")) {
    const after = h.slice("64:ff9b:".length);
    if (after === ":" || after === "::" || after === "") return [0, 0, 0, 0];
    const dotted = after.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (dotted) {
      const p = dotted[1]!.split(".").map((x) => Number.parseInt(x, 10));
      if (p.length === 4) return [p[0]!, p[1]!, p[2]!, p[3]!];
    }
    const hex = after.match(/([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const hi = Number.parseInt(hex[1]!, 16);
      const lo = Number.parseInt(hex[2]!, 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
      }
    }
  }

  if (isIP(h) === 4) {
    const p = h.split(".").map((x) => Number.parseInt(x, 10));
    if (p.length === 4) return [p[0]!, p[1]!, p[2]!, p[3]!];
  }

  // Decimal dword
  if (/^\d+$/.test(h)) {
    const n = Number.parseInt(h, 10);
    return dwordToOctets(n);
  }
  // Hex dword
  if (/^0x[0-9a-f]+$/i.test(h)) {
    const n = Number.parseInt(h, 16);
    return dwordToOctets(n);
  }

  return null;
}

const BLOCKED_NAMES = new Set(["localhost", "metadata.google.internal", "metadata.google"]);

/**
 * Reference: should this hostname be refused for egress?
 * Covers IP encodings, blocked names, *.localhost, and trailing-dot variants.
 */
export function referenceHostnameBlocked(host: string): boolean {
  let h = host.toLowerCase().replace(/^\[|\]$/g, "");
  while (h.endsWith(".")) h = h.slice(0, -1);
  if (!h) return true;
  if (BLOCKED_NAMES.has(h) || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "::") return true;
  if (h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) return true;
  const octets = referenceDecodeToIpv4(h);
  if (octets) return ipv4OctetsPrivate(octets);
  return false;
}

/** Build https URL for a host (bracket IPv6). */
export function httpsUrlForHost(host: string): string {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `https://${h}/openapi.json`;
}
