/**
 * Canonical SSRF helpers for user-supplied fetch URLs (audit 5.07 / P7).
 *
 * Classification uses Node `net.BlockList` with separate IPv4 and IPv6 lists
 * (a shared list that includes `::ffff:0:0/96` treats every IPv4 as mapped and
 * falsely matches public v4). Connect-time DNS is gated via undici
 * `Agent` `connect.lookup` so rebinding after a pre-check cannot slip through.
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

/** IPv4 ranges refused for egress (RFC1918, loopback, link-local, CGNAT, "this" network). */
function buildIpv4BlockList(): BlockList {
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

/**
 * IPv6 ranges refused for egress.
 * Kept separate from the IPv4 list: adding `::ffff:0:0/96` to a shared BlockList
 * makes `check(publicV4, "ipv4")` return true (Node matches v4 as mapped).
 */
function buildIpv6BlockList(): BlockList {
  const b = new BlockList();
  b.addSubnet("::1", 128, "ipv6");
  b.addSubnet("::", 128, "ipv6");
  b.addSubnet("fc00::", 7, "ipv6"); // ULA
  b.addSubnet("fe80::", 10, "ipv6"); // link-local (not merely fe80::/16)
  b.addSubnet("::ffff:0:0", 96, "ipv6"); // IPv4-mapped — entire prefix
  b.addSubnet("64:ff9b::", 96, "ipv6"); // well-known NAT64 — entire prefix
  b.addSubnet("::ffff:0:0:0", 96, "ipv6"); // IPv4-translated
  b.addSubnet("2002::", 16, "ipv6"); // 6to4
  b.addSubnet("::", 96, "ipv6"); // IPv4-compatible (::a.b.c.d / ::7f00:1)
  return b;
}

const IPV4_BLOCK = buildIpv4BlockList();
const IPV6_BLOCK = buildIpv6BlockList();

/**
 * Expand IPv4-mapped IPv6 (`::ffff:127.0.0.1` or Node's `::ffff:7f00:1`) to dotted IPv4.
 * Kept for callers/tests; classification blocks the whole `::ffff:0:0/96` prefix.
 */
export function expandIpv4MappedIpv6(host: string): string | null {
  const h = host.toLowerCase();
  if (!h.startsWith("::ffff:")) return null;
  // IPv4-translated uses `::ffff:0:…` — not the classic mapped form.
  if (h.startsWith("::ffff:0:")) return null;
  const rest = h.slice("::ffff:".length);
  if (isIP(rest) === 4) return rest;
  const hexParts = rest.split(":");
  if (hexParts.length === 2) {
    const hi = Number.parseInt(hexParts[0]!, 16);
    const lo = Number.parseInt(hexParts[1]!, 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

/**
 * Expand well-known NAT64 prefix `64:ff9b::/96` to the embedded IPv4 address.
 * Kept for callers/tests; classification blocks the whole NAT64 prefix.
 */
export function expandNat64Ipv4(host: string): string | null {
  const h = host.toLowerCase();
  if (!h.startsWith("64:ff9b:")) return null;
  const after = h.slice("64:ff9b:".length);
  if (after === ":" || after === "::" || after === "") return "0.0.0.0";
  const dotted = after.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  const hex = after.match(/([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16);
    const lo = Number.parseInt(hex[2]!, 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  const single = after.match(/^:+([0-9a-f]{1,4})$/);
  if (single) {
    const lo = Number.parseInt(single[1]!, 16);
    if (Number.isFinite(lo)) {
      return `0.0.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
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

/** True for loopback, RFC1918, link-local, CGNAT, ULA, mapped/NAT64/6to4 prefixes, etc. */
export function isPrivateOrLoopbackIp(host: string): boolean {
  const h = normalizeIpHost(host);
  if (!h) return true;
  const v = isIP(h);
  if (v === 4) return IPV4_BLOCK.check(h, "ipv4");
  if (v === 6) return IPV6_BLOCK.check(h, "ipv6");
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
        // undici LookupFunction is a subset of Node's overloaded dns.lookup.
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
  redirect?: RequestRedirect;
  signal?: AbortSignal;
  dispatcher?: Dispatcher;
};

/** undici fetch through the SSRF-guarded dispatcher (override `dispatcher` in tests). */
export function safeSourceFetch(
  input: string | URL,
  init: SafeSourceFetchInit = {}
): Promise<Response> {
  const { dispatcher, ...rest } = init;
  return undiciFetch(String(input), {
    ...rest,
    dispatcher: dispatcher ?? getSafeSourceDispatcher(),
  }) as unknown as Promise<Response>;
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

  let host = parsed.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  host = stripTrailingDnsDots(host);
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) {
    throw new Error("Source URL host is not allowed.");
  }
  if (isPrivateOrLoopbackIp(host)) {
    throw new Error("Source URL must not target private or loopback addresses.");
  }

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

const MAX_SAFE_SOURCE_REDIRECTS = 5;

/**
 * Fetch a user URL with parse-time checks, connect-time SSRF lookup, and
 * manual redirect re-validation (audit 2.09 / P7 rebinding).
 */
export async function fetchSafeSourceUrlImpl(
  raw: string,
  options: {
    fetchFn?: (input: string, init?: SafeSourceFetchInit) => Promise<Response>;
    lookup?: DnsLookupFn;
    dispatcher?: Dispatcher;
  } = {}
): Promise<{ url: URL; response: Response }> {
  const lookup = options.lookup;
  const dispatcher =
    options.dispatcher ?? (lookup ? createSafeSourceDispatcher(lookup) : getSafeSourceDispatcher());
  const fetchFn =
    options.fetchFn ??
    ((input: string, init?: SafeSourceFetchInit) =>
      safeSourceFetch(input, { ...init, dispatcher }));

  const url = await assertSafeSourceFetchUrlResolved(raw, { lookup });
  // codeql[js/request-forgery]: href validated; connect.lookup refuses private IPs.
  let response = await fetchFn(url.href, { redirect: "manual" });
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
    response = await fetchFn(current.href, { redirect: "manual" });
  }
  if (response.status >= 300 && response.status < 400) {
    throw new Error("Source URL redirect limit exceeded.");
  }
  return { url, response };
}

export function fetchSafeSourceUrlEffect(
  raw: string,
  options?: Parameters<typeof fetchSafeSourceUrlImpl>[1]
): Effect.Effect<{ url: URL; response: Response }, Error> {
  return Effect.tryPromise({
    try: () => fetchSafeSourceUrlImpl(raw, options),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

/** Promise façade — prefer {@link fetchSafeSourceUrlEffect}. */
export async function fetchSafeSourceUrl(
  raw: string,
  options?: Parameters<typeof fetchSafeSourceUrlImpl>[1]
): Promise<{ url: URL; response: Response }> {
  return Effect.runPromise(fetchSafeSourceUrlEffect(raw, options));
}
