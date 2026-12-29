/**
 * Egress / SSRF chokepoint (audit 5.07).
 * Canonical implementation lives here; `clawql-api` re-exports for compatibility.
 * Domain wrappers (callback HTTPS-only, web loopback allow, schedule allowlist) stay thin.
 */
export {
  assertSafeSourceFetchUrl,
  assertSafeSourceFetchUrlResolved,
  assertSafeSourceFetchUrlResolvedEffect,
  createSafeSourceDispatcher,
  createSsrfGuardedLookup,
  expandIpv4MappedIpv6,
  expandNat64Ipv4,
  extractEmbeddedIpv4,
  extractEmbeddedIpv4FromBytes,
  fetchSafeSourceUrl,
  fetchSafeSourceUrlEffect,
  fetchSafeSourceUrlImpl,
  getSafeSourceDispatcher,
  ipv6LiteralToBytes,
  isPrivateOrLoopbackIp,
  readBodyUpTo,
  safeSourceFetch,
  stripTrailingDnsDots,
  type AssertSafeSourceFetchUrlResolvedOptions,
  type DnsLookupFn,
  type FetchSafeSourceUrlOptions,
  type SafeSourceFetchInit,
} from "./safe-source-url.js";
