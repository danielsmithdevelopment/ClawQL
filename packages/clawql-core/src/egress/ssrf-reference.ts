/**
 * P7 test-only reference SSRF classifier.
 *
 * Intentionally independent of production helpers:
 * - IPv4 encodings → WHATWG `URL` hostname normalization (same path as fetch)
 * - Ranges → Node `net.BlockList` (IPv4 private ranges + native IPv6)
 * - Embedding forms → build 16 bytes locally and slice out the IPv4 (RFC layouts)
 *
 * Do not import expand/NAT64 parsers from `safe-source-url.ts`.
 */
import { isIP, BlockList } from "node:net";

export type Ipv4Octets = readonly [number, number, number, number];

function referenceIpv4BlockList(): BlockList {
  const b = new BlockList();
  b.addSubnet("0.0.0.0", 8, "ipv4");
  b.addSubnet("10.0.0.0", 8, "ipv4");
  b.addSubnet("127.0.0.0", 8, "ipv4");
  b.addSubnet("169.254.0.0", 16, "ipv4");
  b.addSubnet("172.16.0.0", 12, "ipv4");
  b.addSubnet("192.168.0.0", 16, "ipv4");
  b.addSubnet("100.64.0.0", 10, "ipv4");
  b.addSubnet("192.0.0.0", 24, "ipv4");
  b.addSubnet("224.0.0.0", 4, "ipv4");
  b.addSubnet("240.0.0.0", 4, "ipv4");
  b.addAddress("168.63.129.16", "ipv4");
  return b;
}

function referenceIpv6NativeBlockList(): BlockList {
  const b = new BlockList();
  b.addSubnet("::1", 128, "ipv6");
  b.addSubnet("::", 128, "ipv6");
  b.addSubnet("fc00::", 7, "ipv6");
  b.addSubnet("fe80::", 10, "ipv6");
  b.addSubnet("fec0::", 10, "ipv6");
  b.addSubnet("ff00::", 8, "ipv6");
  b.addSubnet("2001::", 32, "ipv6");
  return b;
}

const REF_V4 = referenceIpv4BlockList();
const REF_V6_NATIVE = referenceIpv6NativeBlockList();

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

/** Independent IPv6 → 16-byte expansion (mirrors WHATWG-accepted forms). */
function referenceIpv6ToBytes(addr: string): Uint8Array | null {
  const s = addr.toLowerCase().replace(/^\[|\]$/g, "");
  if (!s || isIP(s) !== 6) return null;

  let head = s;
  let v4: number[] | null = null;
  const dottedTail = s.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dottedTail) {
    head = dottedTail[1]!;
    const parts = dottedTail[2]!.split(".").map((x) => Number.parseInt(x, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
      return null;
    }
    v4 = parts;
  }

  const sides = head.split("::");
  if (sides.length > 2) return null;
  const left = sides[0] === "" ? [] : sides[0]!.split(":").filter(Boolean);
  const right =
    sides.length === 2 ? (sides[1] === "" ? [] : sides[1]!.split(":").filter(Boolean)) : [];
  const hextetSlots = 8 - (v4 ? 2 : 0);
  const need = hextetSlots - left.length - right.length;
  if (need < 0) return null;
  if (sides.length === 1 && need !== 0) return null;

  const hextets: number[] = [
    ...left.map((h) => Number.parseInt(h, 16)),
    ...Array(sides.length === 2 ? need : 0).fill(0),
    ...right.map((h) => Number.parseInt(h, 16)),
  ];
  if (v4) {
    hextets.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
  }
  if (hextets.length !== 8 || hextets.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (hextets[i]! >> 8) & 0xff;
    out[i * 2 + 1] = hextets[i]! & 0xff;
  }
  return out;
}

function prefixEq(bytes: Uint8Array, prefix: number[]): boolean {
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

const LOCAL_USE_NAT64_PREFIX = [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01];

/** Prefix lengths that fit inside 64:ff9b:1::/48. PL 32/40 do not — see production comment. */
const LOCAL_USE_NAT64_PREFIX_LENGTHS = [48, 56, 64, 96] as const;

function extractRfc6052Ipv4(bytes: Uint8Array, prefixLength: number): string | null {
  const u = bytes[8]!;
  const dotted = (a: number, b: number, c: number, d: number) => `${a}.${b}.${c}.${d}`;
  switch (prefixLength) {
    case 48:
      if (u !== 0) return null;
      return dotted(bytes[6]!, bytes[7]!, bytes[9]!, bytes[10]!);
    case 56:
      if (u !== 0) return null;
      return dotted(bytes[7]!, bytes[9]!, bytes[10]!, bytes[11]!);
    case 64:
      if (u !== 0) return null;
      return dotted(bytes[9]!, bytes[10]!, bytes[11]!, bytes[12]!);
    case 96:
      return dotted(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    default:
      return null;
  }
}

function localUseNat64EmbeddedIpv4s(bytes: Uint8Array): string[] {
  if (!prefixEq(bytes, LOCAL_USE_NAT64_PREFIX)) return [];
  const out: string[] = [];
  for (const pl of LOCAL_USE_NAT64_PREFIX_LENGTHS) {
    const v4 = extractRfc6052Ipv4(bytes, pl);
    if (v4) out.push(v4);
  }
  return out;
}

/** Slice embedded IPv4 from known embedding layouts (independent of production). */
function referenceExtractEmbeddedIpv4(bytes: Uint8Array): string | "malformed" | null {
  if (bytes.length !== 16) return "malformed";

  if (prefixEq(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff])) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  if (prefixEq(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0])) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  if (prefixEq(bytes, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0])) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  if (prefixEq(bytes, LOCAL_USE_NAT64_PREFIX)) {
    const pl48 = extractRfc6052Ipv4(bytes, 48);
    return pl48 ?? "malformed";
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return `${bytes[2]}.${bytes[3]}.${bytes[4]}.${bytes[5]}`;
  }
  let first96Zero = true;
  for (let i = 0; i < 12; i += 1) {
    if (bytes[i] !== 0) {
      first96Zero = false;
      break;
    }
  }
  if (first96Zero) {
    return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  }
  return null;
}

/** Reference IP policy after URL normalization (IPv4/IPv6 literals only). */
export function referenceIpBlocked(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  const v = isIP(h);
  if (v === 4) return REF_V4.check(h, "ipv4");
  if (v === 6) {
    if (REF_V6_NATIVE.check(h, "ipv6")) return true;
    const bytes = referenceIpv6ToBytes(h);
    if (!bytes) return true;
    if (prefixEq(bytes, LOCAL_USE_NAT64_PREFIX)) {
      const candidates = localUseNat64EmbeddedIpv4s(bytes);
      if (candidates.length === 0) return true;
      return candidates.some((ip) => REF_V4.check(ip, "ipv4"));
    }
    const embedded = referenceExtractEmbeddedIpv4(bytes);
    if (embedded === "malformed") return true;
    if (embedded) return REF_V4.check(embedded, "ipv4");
    return false;
  }
  return false;
}

/**
 * Reference: should this hostname be refused for egress?
 * Name rules match production; IP rules never apply `fc`/`fd` to DNS labels.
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
