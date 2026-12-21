/**
 * URL rules for the org local-inference endpoint.
 *
 * Loopback http stays allowed for a same-machine console. Any other host
 * must be https and a DNS name (MagicDNS, ts.net, or an operator domain).
 * Public or private IPs are refused so mixed-content cannot be bypassed
 * with an address literal.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export type LocalInferenceCertTier = "own-domain" | "internal-acme" | "airgap";

export const LOCAL_INFERENCE_CERT_TIERS: readonly LocalInferenceCertTier[] = [
  "own-domain",
  "internal-acme",
  "airgap",
];

export function isLocalInferenceCertTier(value: unknown): value is LocalInferenceCertTier {
  return (
    value === "own-domain" || value === "internal-acme" || value === "airgap"
  );
}

export function normalizeLocalInferenceUrl(raw: string): string {
  return raw.trim().replace(/\/$/, "");
}

function hostnameOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(host);
}

function isIpv4Literal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isIpv6Literal(host: string): boolean {
  return host.includes(":");
}

export function isIpLiteralHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return isIpv4Literal(host) || isIpv6Literal(host);
}

function isDnsHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (isIpLiteralHostname(host)) return false;
  // Labels: letters, digits, hyphen; no empty labels. Single-label MagicDNS is allowed.
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i.test(
    host,
  );
}

const REFUSED_URL_PROTOCOLS = new Set(["javascript:", "data:", "vbscript:"]);

function refuseDangerousUrl(raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Local inference URL is empty");
  }
  if (/^(javascript|data|vbscript):/i.test(trimmed)) {
    throw new Error("Local inference URL must not use javascript:, data:, or vbscript:");
  }
}

/**
 * Parse and validate a local-inference URL for registration or loopback use.
 * Does not by itself allow an arbitrary remote URL for Agent Chat — see
 * {@link assertAgentChatLocalModelUrl}.
 */
export function parseLocalInferenceUrl(raw: string): URL {
  refuseDangerousUrl(raw);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Local inference URL is not a valid URL");
  }
  if (REFUSED_URL_PROTOCOLS.has(url.protocol.toLowerCase())) {
    throw new Error("Local inference URL must not use javascript:, data:, or vbscript:");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Local inference URL must be http or https");
  }
  if (url.username || url.password) {
    throw new Error("Local inference URL must not include credentials");
  }
  return url;
}

/**
 * Registration rules: loopback http/https, or https DNS name for mesh nodes.
 */
export function assertRegisterableLocalInferenceUrl(raw: string): URL {
  const url = parseLocalInferenceUrl(raw);
  const host = hostnameOf(url);
  if (isLoopbackHostname(host)) {
    return url;
  }
  if (url.protocol !== "https:") {
    throw new Error("Non-loopback local inference URL must use https");
  }
  if (isIpLiteralHostname(host)) {
    throw new Error(
      "Local inference hostname must be a DNS name (MagicDNS, ts.net, or operator domain), not an IP address",
    );
  }
  if (!isDnsHostname(host)) {
    throw new Error(
      "Local inference hostname must be a DNS name (MagicDNS, ts.net, or operator domain)",
    );
  }
  return url;
}

function urlsMatch(a: URL, b: URL): boolean {
  return (
    a.protocol === b.protocol &&
    hostnameOf(a) === hostnameOf(b) &&
    (a.port || defaultPort(a.protocol)) === (b.port || defaultPort(b.protocol)) &&
    normalizePath(a.pathname) === normalizePath(b.pathname)
  );
}

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : "80";
}

function normalizePath(pathname: string): string {
  if (!pathname || pathname === "/") return "";
  return pathname.replace(/\/$/, "");
}

/**
 * Agent Chat local-model allowlist: loopback, plus the org's registered
 * HTTPS URL when one is stored. Arbitrary remote http (LAN or public) stays refused.
 */
export function assertAgentChatLocalModelUrl(
  base: string,
  registeredHttpsUrl?: string | null,
): URL {
  const url = parseLocalInferenceUrl(base);
  const host = hostnameOf(url);
  if (isLoopbackHostname(host)) {
    return url;
  }
  const registered = registeredHttpsUrl?.trim();
  if (registered) {
    const allowed = assertRegisterableLocalInferenceUrl(registered);
    if (!isLoopbackHostname(hostnameOf(allowed)) && urlsMatch(url, allowed)) {
      return url;
    }
  }
  throw new Error(
    "Local model URL must stay on this machine or match the registered org HTTPS endpoint",
  );
}
