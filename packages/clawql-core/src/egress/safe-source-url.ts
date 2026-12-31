/**
 * Canonical SSRF helpers for user-supplied fetch URLs (audit 5.07 / P7).
 *
 * Classification uses Node `net.BlockList` with **separate** IPv4 and IPv6 lists
 * (a shared list that includes `::ffff:0:0/96` treats every IPv4 as mapped and
 * falsely matches public v4). IPv6 embedding forms (mapped, NAT64, 6to4, …)
 * decode the embedded IPv4 and check that against the IPv4 list — so DNS64
 * answers for public IPv4-only hosts still work on IPv6-only networks.
 *
 * Connect-time DNS is gated via undici `Agent` `connect.lookup` so rebinding
 * after a pre-check cannot slip through.
 *
 * Prefer {@link fetchSafeSourceUrlEffect} / {@link assertSafeSourceFetchUrlResolvedEffect}.
 */

import {
  lookup as dnsLookup,
  type LookupAddress,
  type LookupAllOptions,
  type LookupOneOptions,
  type LookupOptions,
} from "node:dns";
import { isIP, BlockList } from "node:net";
import { Effect } from "effect";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal", "metadata.google"]);

/**
 * IPv4 ranges refused for egress: RFC1918, loopback, link-local, CGNAT, "this" network,
 * and the special-purpose ranges that no public service answers on. 198.18.0.0/15 is left
 * out: VPN and sandbox resolvers hand it out for ordinary public names.
 */
function buildIpv4BlockList(): BlockList {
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
  // Azure's host service has a public-looking address that only a virtual machine reaches.
  b.addAddress("168.63.129.16", "ipv4");
  return b;
}

/**
 * Native IPv6 ranges refused without decoding (ULA, link-local, ::1, unspecified).
 * Embedding prefixes are **not** listed here — see {@link extractEmbeddedIpv4FromBytes}.
 */
function buildIpv6NativeBlockList(): BlockList {
  const b = new BlockList();
  b.addSubnet("::1", 128, "ipv6");
  b.addSubnet("::", 128, "ipv6");
  b.addSubnet("fc00::", 7, "ipv6");
  b.addSubnet("fe80::", 10, "ipv6");
  b.addSubnet("fec0::", 10, "ipv6");
  b.addSubnet("ff00::", 8, "ipv6");
  // Teredo hides an IPv4 address that this module does not decode.
  b.addSubnet("2001::", 32, "ipv6");
  return b;
}

const IPV4_BLOCK = buildIpv4BlockList();
const IPV6_NATIVE_BLOCK = buildIpv6NativeBlockList();

function octetsToDotted(a: number, b: number, c: number, d: number): string {
  return `${a}.${b}.${c}.${d}`;
}

/**
 * Expand a textual IPv6 address to 16 bytes (supports `::` and dotted-v4 tails).
 * Returns null when the text is not a well-formed IPv6 literal.
 */
export function ipv6LiteralToBytes(addr: string): Uint8Array | null {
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
  if (sides.length === 2 && need === 0 && left.length + right.length !== hextetSlots) {
    // `::` with nothing to fill is only valid when the address is empty on one side
    // and the other already accounts for all slots — allow need===0.
  }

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

function bytesMatchPrefix(bytes: Uint8Array, prefix: number[]): boolean {
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

/** Local-use NAT64 allocation `64:ff9b:1::/48` (RFC 8215). */
const LOCAL_USE_NAT64_PREFIX = [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01];

/**
 * RFC 6052 prefix lengths that can sit inside `64:ff9b:1::/48`.
 * 32 and 40 are shorter than the allocation: PL=32 would read the reserved
 * hextet `0001` as `0.1.0.0/16` (always inside `0.0.0.0/8`) and refuse every
 * address, including public DNS64 embeds. PL=40's first IPv4 octet is stuck
 * at 1, which is not in the private set, so it never changes the decision.
 */
const LOCAL_USE_NAT64_PREFIX_LENGTHS = [48, 56, 64, 96] as const;

/**
 * Embedded IPv4 at one RFC 6052 prefix length.
 * Returns null when that length's `u` octet (bits 64–71) is not 0.
 * PL=96 has no `u` octet.
 */
function extractRfc6052Ipv4(bytes: Uint8Array, prefixLength: number): string | null {
  const u = bytes[8]!;
  switch (prefixLength) {
    case 48:
      if (u !== 0) return null;
      return octetsToDotted(bytes[6]!, bytes[7]!, bytes[9]!, bytes[10]!);
    case 56:
      if (u !== 0) return null;
      return octetsToDotted(bytes[7]!, bytes[9]!, bytes[10]!, bytes[11]!);
    case 64:
      if (u !== 0) return null;
      return octetsToDotted(bytes[9]!, bytes[10]!, bytes[11]!, bytes[12]!);
    case 96:
      return octetsToDotted(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    default:
      return null;
  }
}

function isLocalUseNat64Prefix(bytes: Uint8Array): boolean {
  return bytesMatchPrefix(bytes, LOCAL_USE_NAT64_PREFIX);
}

/** Every well-formed RFC 6052 embedding under the local-use prefix. */
function localUseNat64EmbeddedIpv4s(bytes: Uint8Array): string[] {
  const out: string[] = [];
  for (const pl of LOCAL_USE_NAT64_PREFIX_LENGTHS) {
    const v4 = extractRfc6052Ipv4(bytes, pl);
    if (v4) out.push(v4);
  }
  return out;
}

/**
 * If `bytes` is an IPv6 embedding of an IPv4 address, return the dotted IPv4.
 * Returns `"malformed"` when the form is recognized but structurally invalid
 * (refuse). Returns `null` when the address is not an embedding form.
 *
 * Covers: IPv4-mapped, IPv4-translated, IPv4-compatible, well-known NAT64
 * `64:ff9b::/96`, local-use NAT64 `64:ff9b:1::/48` (RFC 6052 prefix lengths
 * 48, 56, 64, and 96 — refuse if any embedding is private), and 6to4 `2002::/16`.
 */
export function extractEmbeddedIpv4FromBytes(bytes: Uint8Array): string | "malformed" | null {
  if (bytes.length !== 16) return "malformed";

  // IPv4-mapped ::ffff:0:0/96 — bytes 0..9 zero, 10..11 = ff ff, 12..15 = v4
  if (bytesMatchPrefix(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff])) {
    return octetsToDotted(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  }

  // IPv4-translated ::ffff:0:0:0/96 — 0..7 zero, 8..9 = ff ff, 10..11 = 0, 12..15 = v4
  if (bytesMatchPrefix(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0])) {
    return octetsToDotted(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  }

  // Well-known NAT64 64:ff9b::/96
  if (bytesMatchPrefix(bytes, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0])) {
    return octetsToDotted(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  }

  // Local-use NAT64 64:ff9b:1::/48. Single-value callers see the PL=48
  // embedding when its `u` octet is 0. Private classification uses every
  // applicable prefix length — see {@link isPrivateOrLoopbackIp}.
  if (isLocalUseNat64Prefix(bytes)) {
    const pl48 = extractRfc6052Ipv4(bytes, 48);
    return pl48 ?? "malformed";
  }

  // 6to4 2002::/16 — IPv4 in bytes 2..5
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return octetsToDotted(bytes[2]!, bytes[3]!, bytes[4]!, bytes[5]!);
  }

  // IPv4-compatible ::/96 (deprecated) — first 96 bits zero, not :: or ::1 alone
  // (:: and ::1 are handled by the native BlockList before we get here when called
  // from isPrivateOrLoopbackIp, but extract still returns the embedded v4).
  let first96Zero = true;
  for (let i = 0; i < 12; i += 1) {
    if (bytes[i] !== 0) {
      first96Zero = false;
      break;
    }
  }
  if (first96Zero) {
    return octetsToDotted(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  }

  return null;
}

/** Decode embedding forms from an IPv6 host string. */
export function extractEmbeddedIpv4(host: string): string | "malformed" | null {
  const bytes = ipv6LiteralToBytes(host);
  if (!bytes) return isIP(host) === 6 ? "malformed" : null;
  return extractEmbeddedIpv4FromBytes(bytes);
}

/**
 * Expand IPv4-mapped IPv6 (`::ffff:127.0.0.1` or Node's `::ffff:7f00:1`) to dotted IPv4.
 */
export function expandIpv4MappedIpv6(host: string): string | null {
  const embedded = extractEmbeddedIpv4(host);
  if (embedded === "malformed" || embedded === null) return null;
  const bytes = ipv6LiteralToBytes(host);
  if (!bytes) return null;
  // Only classic mapped (::ffff:0:0/96), not translated.
  if (!bytesMatchPrefix(bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff])) return null;
  return embedded;
}

/**
 * Expand well-known NAT64 prefix `64:ff9b::/96` to the embedded IPv4 address.
 */
export function expandNat64Ipv4(host: string): string | null {
  const h = host.toLowerCase();
  if (!h.startsWith("64:ff9b:")) return null;
  const embedded = extractEmbeddedIpv4(h);
  if (embedded === "malformed" || embedded === null) return null;
  const bytes = ipv6LiteralToBytes(h);
  if (!bytes) return null;
  if (!bytesMatchPrefix(bytes, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0])) {
    // Local-use /48 also starts with 64:ff9b: — allow expand for /96 only here.
    return null;
  }
  return embedded;
}

/** Strip trailing DNS dots (`127.0.0.1.` / `localhost.`). */
export function stripTrailingDnsDots(host: string): string {
  let h = host;
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

function normalizeIpHost(host: string): string {
  let h = stripTrailingDnsDots(host.toLowerCase());
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return h;
}

/**
 * True for loopback, RFC1918, link-local, CGNAT, ULA, and embedding forms whose
 * embedded IPv4 is private. Public IPv4 embedded in NAT64/mapped/6to4 is allowed
 * (IPv6-only + DNS64 deployments).
 */
export function isPrivateOrLoopbackIp(host: string): boolean {
  const h = normalizeIpHost(host);
  if (!h) return true;
  const v = isIP(h);
  if (v === 4) return IPV4_BLOCK.check(h, "ipv4");
  if (v === 6) {
    if (IPV6_NATIVE_BLOCK.check(h, "ipv6")) return true;
    const bytes = ipv6LiteralToBytes(h);
    if (!bytes) return true;
    if (isLocalUseNat64Prefix(bytes)) {
      const candidates = localUseNat64EmbeddedIpv4s(bytes);
      if (candidates.length === 0) return true;
      return candidates.some((ip) => IPV4_BLOCK.check(ip, "ipv4"));
    }
    const embedded = extractEmbeddedIpv4FromBytes(bytes);
    if (embedded === "malformed") return true;
    if (embedded) return IPV4_BLOCK.check(embedded, "ipv4");
    return false;
  }
  return false;
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

export type DnsLookupFn = {
  (
    hostname: string,
    options: LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void
  ): void;
  (
    hostname: string,
    options: LookupOneOptions | number | undefined,
    callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void
  ): void;
  (
    hostname: string,
    callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void
  ): void;
};

function ssrfPrivateResolveError(): NodeJS.ErrnoException {
  const err = new Error(
    "Source URL must not resolve to private or loopback addresses."
  ) as NodeJS.ErrnoException;
  err.code = "ERR_CLAWQL_SSRF_PRIVATE";
  return err;
}

/**
 * Wrap a `dns.lookup`-compatible function so every returned address is checked
 * with {@link isPrivateOrLoopbackIp}. Use as undici `connect.lookup` so the
 * refusal happens at connection time (closes DNS-rebinding TOCTOU).
 */
export function createSsrfGuardedLookup(
  inner: DnsLookupFn = dnsLookup as DnsLookupFn
): DnsLookupFn {
  const guarded = ((
    hostname: string,
    optionsOrCb: LookupOptions | number | LookupCallback | undefined,
    maybeCb?: LookupCallback
  ) => {
    const options =
      typeof optionsOrCb === "function" || optionsOrCb === undefined ? undefined : optionsOrCb;
    const callback = (typeof optionsOrCb === "function" ? optionsOrCb : maybeCb) as
      LookupCallback | undefined;
    if (!callback) {
      throw new Error("createSsrfGuardedLookup: callback required");
    }

    const onResult: LookupCallback = (err, address, family) => {
      if (err) {
        callback(err, address as never, family);
        return;
      }
      const list = Array.isArray(address)
        ? address
        : [{ address: address as string, family: family ?? 4 }];
      for (const entry of list) {
        if (isPrivateOrLoopbackIp(entry.address)) {
          callback(ssrfPrivateResolveError(), address as never, family);
          return;
        }
      }
      callback(null, address as never, family);
    };

    if (options === undefined) {
      (inner as (h: string, cb: LookupCallback) => void)(hostname, onResult);
      return;
    }
    (inner as (h: string, o: LookupOptions | number, cb: LookupCallback) => void)(
      hostname,
      options,
      onResult
    );
  }) as DnsLookupFn;
  return guarded;
}

let defaultDispatcher: Dispatcher | undefined;

/** Shared undici Agent whose connect.lookup refuses private/loopback addresses. */
export function getSafeSourceDispatcher(): Dispatcher {
  if (!defaultDispatcher) {
    defaultDispatcher = new Agent({
      connect: {
        lookup: createSsrfGuardedLookup() as never,
      },
    });
  }
  return defaultDispatcher;
}

/** Build a one-off dispatcher with an injectable lookup (tests / custom resolvers). */
export function createSafeSourceDispatcher(lookup: DnsLookupFn): Dispatcher {
  return new Agent({
    connect: {
      lookup: createSsrfGuardedLookup(lookup) as never,
    },
  });
}

export type SafeSourceFetchInit = {
  method?: string;
  headers?: HeadersInit;
  body?: string | Uint8Array | null;
  /** Never "follow": a redirect to a literal private address would not be checked. */
  redirect?: "manual" | "error";
  signal?: AbortSignal;
  dispatcher?: Dispatcher;
};

/**
 * undici fetch through the SSRF-guarded dispatcher (override `dispatcher` in tests).
 *
 * Refuses a private address however it is written: by name when connecting, and as a
 * literal here, because a literal is never looked up. Redirects are refused unless the
 * caller asks for "manual" and sends the next address through here again.
 */
export async function safeSourceFetch(
  input: string | URL,
  init: SafeSourceFetchInit = {}
): Promise<Response> {
  const { dispatcher, ...rest } = init;
  assertPublicHost(new URL(String(input)));
  return undiciFetch(String(input), {
    redirect: "error",
    ...rest,
    dispatcher: dispatcher ?? getSafeSourceDispatcher(),
  }) as unknown as Promise<Response>;
}

function assertPublicHost(url: URL): void {
  const host = normalizeIpHost(url.hostname);
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) {
    throw new Error("Source URL host is not allowed.");
  }
  if (isPrivateOrLoopbackIp(host)) {
    throw new Error("Source URL must not target private or loopback addresses.");
  }
}

/** Allow HTTPS (and optional HTTP) fetches to public hosts only — blocks SSRF to private networks. */
export function assertSafeSourceFetchUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Invalid source URL.");
  }

  const regulated = process.env.CLAWQL_TIER?.trim().toLowerCase() === "regulated";
  const allowHttp = !regulated && process.env.CLAWQL_SOURCES_ALLOW_HTTP?.trim() === "1";
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error("Source URL must use HTTPS.");
  }

  assertPublicHost(parsed);
  return parsed;
}

export type AssertSafeSourceFetchUrlResolvedOptions = {
  /** Injectable dns.lookup (defaults to node:dns.lookup). */
  lookup?: DnsLookupFn;
};

/** Resolve hostname and refuse if any address is private/loopback (pre-check; connect-time is authoritative). */
export async function assertSafeSourceFetchUrlResolved(
  raw: string,
  options: AssertSafeSourceFetchUrlResolvedOptions = {}
): Promise<URL> {
  const url = assertSafeSourceFetchUrl(raw);
  let host = url.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  host = stripTrailingDnsDots(host);
  if (isIP(host)) return url;

  const lookupFn = createSsrfGuardedLookup(options.lookup ?? (dnsLookup as DnsLookupFn));
  await new Promise<void>((resolve, reject) => {
    lookupFn(host, { all: true }, (err) => {
      if (err) reject(err instanceof Error ? err : new Error(String(err)));
      else resolve();
    });
  });
  return url;
}

/** Effect wrapper around {@link assertSafeSourceFetchUrlResolved}. */
export function assertSafeSourceFetchUrlResolvedEffect(
  raw: string,
  options?: AssertSafeSourceFetchUrlResolvedOptions
): Effect.Effect<URL, Error> {
  return Effect.tryPromise({
    try: () => assertSafeSourceFetchUrlResolved(raw, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/**
 * Read at most `maxBytes` of a response, then stop the download. `Content-Length` can be
 * missing or wrong, so a cap checked after reading everything is no cap.
 */
export async function readBodyUpTo(
  response: Response,
  maxBytes: number
): Promise<{ readonly bytes: Uint8Array; readonly truncated: boolean }> {
  if (!response.body) {
    const all = new Uint8Array(await response.arrayBuffer());
    return { bytes: all.subarray(0, maxBytes), truncated: all.byteLength > maxBytes };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  const bytes = Buffer.concat(chunks).subarray(0, maxBytes);
  return { bytes: new Uint8Array(bytes), truncated: size > maxBytes };
}

const MAX_SAFE_SOURCE_REDIRECTS = 5;
const SAFE_SOURCE_TIMEOUT_MS = 60_000;

export type FetchSafeSourceUrlOptions = {
  /**
   * Test-only fetch that **skips** the connect-time SSRF dispatcher unless it
   * honors `init.dispatcher`. Prefer the default path in production.
   */
  unsafeFetchForTests?: (input: string, init?: SafeSourceFetchInit) => Promise<Response>;
  lookup?: DnsLookupFn;
  dispatcher?: Dispatcher;
};

/**
 * Fetch a user URL with parse-time checks, connect-time SSRF lookup, and
 * manual redirect re-validation (audit 2.09 / P7 rebinding).
 *
 * When {@link FetchSafeSourceUrlOptions.unsafeFetchForTests} is set, the
 * guarded `dispatcher` is still passed in `init` — the injected fetch must
 * honor it (or accept losing rebinding protection intentionally in tests).
 */
export async function fetchSafeSourceUrlImpl(
  raw: string,
  options: FetchSafeSourceUrlOptions = {}
): Promise<{ url: URL; response: Response }> {
  const lookup = options.lookup;
  const dispatcher =
    options.dispatcher ?? (lookup ? createSafeSourceDispatcher(lookup) : getSafeSourceDispatcher());
  const fetchFn =
    options.unsafeFetchForTests ??
    ((input: string, init?: SafeSourceFetchInit) =>
      safeSourceFetch(input, { ...init, dispatcher }));

  // One limit for the whole chain, so a slow server cannot hold a request open for ever.
  const signal = AbortSignal.timeout(SAFE_SOURCE_TIMEOUT_MS);
  const url = await assertSafeSourceFetchUrlResolved(raw, { lookup });
  // codeql[js/request-forgery]: href validated; connect.lookup refuses private IPs.
  let response = await fetchFn(url.href, { redirect: "manual", dispatcher, signal });
  let hops = 0;
  let current = url;
  while (
    hops < MAX_SAFE_SOURCE_REDIRECTS &&
    response.status >= 300 &&
    response.status < 400 &&
    response.headers.get("location")
  ) {
    hops += 1;
    const nextRaw = new URL(response.headers.get("location")!, current).href;
    current = await assertSafeSourceFetchUrlResolved(nextRaw, { lookup });
    response = await fetchFn(current.href, { redirect: "manual", dispatcher, signal });
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error("Source URL redirect limit exceeded.");
  }
  return { url, response };
}

export function fetchSafeSourceUrlEffect(
  raw: string,
  options?: FetchSafeSourceUrlOptions
): Effect.Effect<{ url: URL; response: Response }, Error> {
  return Effect.tryPromise({
    try: () => fetchSafeSourceUrlImpl(raw, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link fetchSafeSourceUrlEffect}. */
export async function fetchSafeSourceUrl(
  raw: string,
  options?: FetchSafeSourceUrlOptions
): Promise<{ url: URL; response: Response }> {
  return Effect.runPromise(fetchSafeSourceUrlEffect(raw, options));
}
