/**
 * Pass-through edge proxy: docs.clawql.com → clawql-docs-astro.pages.dev.
 *
 * Pages Functions trust `X-Forwarded-Host` (allowlisted to docs.clawql.com) for
 * Link / PAYMENT-REQUIRED / discovery origins — this Worker must not buffer or
 * rewrite response bodies. Location is rewritten only when Pages emits an
 * absolute pages.dev redirect (relative Locations pass unchanged).
 *
 * Prefer a native Pages custom domain (`ensure-docs-clawql-pages-domain.sh`)
 * once Zone DNS Edit is available; every request here counts against Workers
 * quota (including static assets).
 */
const PAGES_HOST = "clawql-docs-astro.pages.dev";
const LEGACY_DOCS_HOST = "docs.clawql.com";
const CANONICAL_DOCS_ORIGIN = "https://docs.ontologiql.com";

export function legacyDocsHostRedirect(url) {
  if (url.hostname.toLowerCase() !== LEGACY_DOCS_HOST) return null;
  return Response.redirect(`${CANONICAL_DOCS_ORIGIN}${url.pathname}${url.search}`, 308);
}

export default {
  async fetch(request) {
    const incoming = new URL(request.url);
    const redirect = legacyDocsHostRedirect(incoming);
    if (redirect) return redirect;
    const target = new URL(request.url);
    target.hostname = PAGES_HOST;

    const headers = new Headers(request.headers);
    headers.set("X-Forwarded-Host", incoming.host);
    headers.set("X-Forwarded-Proto", incoming.protocol.replace(":", ""));

    const upstream = await fetch(
      new Request(target.toString(), {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual",
      }),
    );

    const outHeaders = new Headers(upstream.headers);
    const location = outHeaders.get("Location");
    if (location && location.includes(PAGES_HOST)) {
      outHeaders.set(
        "Location",
        location.split(PAGES_HOST).join(incoming.host),
      );
    }
    // pages.dev _headers set X-Robots-Tag for the Pages hostname; do not
    // forward that onto docs.clawql.com (canonical production host).
    outHeaders.delete("X-Robots-Tag");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};
