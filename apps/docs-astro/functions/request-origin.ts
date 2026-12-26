/**
 * Public origin for Link / PAYMENT-REQUIRED / discovery URLs.
 *
 * The edge proxy (`clawql-docs-pages-proxy`) fetches pages.dev and sets
 * `X-Forwarded-Host: docs.clawql.com`. Only that allowlisted host is trusted —
 * a client hitting `*.pages.dev` directly cannot inject an origin.
 */

const ALLOWED_FORWARDED_HOSTS = new Set(["docs.ontologiql.com"]);
const LEGACY_DOCS_HOST = "docs.clawql.com";
const CANONICAL_DOCS_ORIGIN = "https://docs.ontologiql.com";

export function legacyDocsRedirectResponse(request: Request): Response | null {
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
