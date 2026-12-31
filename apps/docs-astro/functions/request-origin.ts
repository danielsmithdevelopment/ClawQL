/**
 * Public origin for Link / PAYMENT-REQUIRED / discovery URLs, plus opt-in
 * page-by-page redirect from legacy `docs.clawql.com` to `docs.ontologiql.com`.
 *
 * Redirects are OFF by default (`CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS=true` to
 * enable) so deploying before `docs.ontologiql.com` DNS + certs are live never
 * takes `docs.clawql.com` offline.
 */

const ALLOWED_FORWARDED_HOSTS = new Set(["docs.ontologiql.com", "docs.clawql.com"]);
const LEGACY_DOCS_HOST = "docs.clawql.com";
const CANONICAL_DOCS_ORIGIN = "https://docs.ontologiql.com";

export function isOntologiqlRedirectsEnabled(
  env?: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env?.CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

export function legacyDocsRedirectResponse(
  request: Request,
  env?: Readonly<Record<string, string | undefined>>,
): Response | null {
  if (!isOntologiqlRedirectsEnabled(env)) return null;
  const url = new URL(request.url);
  const forwarded = request.headers
    .get("X-Forwarded-Host")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase()
    .replace(/:\d+$/, "");
  const host = forwarded || url.hostname.toLowerCase();
  if (host !== LEGACY_DOCS_HOST) return null;
  return Response.redirect(`${CANONICAL_DOCS_ORIGIN}${url.pathname}${url.search}`, 308);
}

export type PublicOrigin = {
  /** Absolute origin used in Link / payment / markdown URLs. */
  origin: string;
  /** True when the request arrived via the allowlisted production proxy. */
  viaProxy: boolean;
};

export function publicOrigin(request: Request): PublicOrigin {
  const url = new URL(request.url);
  const forwarded = request.headers
    .get("X-Forwarded-Host")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwarded && ALLOWED_FORWARDED_HOSTS.has(forwarded)) {
    const rawProto =
      request.headers.get("X-Forwarded-Proto")?.split(",")[0]?.trim().toLowerCase() ||
      "https";
    const proto = rawProto === "http" || rawProto === "https" ? rawProto : "https";
    return { origin: `${proto}://${forwarded}`, viaProxy: true };
  }
  return { origin: url.origin, viaProxy: false };
}

/** Mark direct pages.dev (and any non-proxy) responses as non-canonical. */
export function applyDirectHostRobots(headers: Headers, viaProxy: boolean): void {
  if (!viaProxy) {
    headers.set("X-Robots-Tag", "noindex, nofollow");
  }
}
