/**
 * Caller address for rate limits, read only from the one header the operator names in
 * `CLAWQL_CLIENT_IP_SOURCE`. Any other address header is something the caller can type.
 *
 * Returns null when no source is set or the header is missing. Callers then use the
 * connecting address, or skip the per-address limit.
 */
export function trustedClientIpFromHeaders(
  header: (name: string) => string | undefined,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const clip = (value: string | undefined): string | null => value?.trim().slice(0, 128) || null;
  const source = env.CLAWQL_CLIENT_IP_SOURCE?.trim().toLowerCase();
  if (source === "cloudflare") return clip(header("cf-connecting-ip"));
  if (source === "vercel") return clip(header("x-vercel-forwarded-for")?.split(",")[0]);
  if (source === "real-ip") return clip(header("x-real-ip"));
  const trustedProxies = Number.parseInt(/^xff:(\d+)$/.exec(source ?? "")?.[1] ?? "0", 10);
  if (trustedProxies < 1) return null;
  // Each proxy appends the peer it saw, so only the last N entries are real.
  const hops = (header("x-forwarded-for") ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  return hops.length < trustedProxies ? null : clip(hops[hops.length - trustedProxies]);
}
