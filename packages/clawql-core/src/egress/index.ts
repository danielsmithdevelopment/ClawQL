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
  fetchSafeSourceUrl,
  fetchSafeSourceUrlEffect,
  fetchSafeSourceUrlImpl,
  getSafeSourceDispatcher,
  isPrivateOrLoopbackIp,
  safeSourceFetch,
  stripTrailingDnsDots,
  type AssertSafeSourceFetchUrlResolvedOptions,
  type DnsLookupFn,
  type SafeSourceFetchInit,
} from "./safe-source-url.js";
