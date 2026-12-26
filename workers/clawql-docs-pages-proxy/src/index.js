/**
 * Pass-through edge proxy: docs.ontologiql.com / docs.clawql.com → clawql-docs-astro.pages.dev.
 *
 * Whole-domain redirects from `docs.clawql.com` to `docs.ontologiql.com` are
 * gated behind `CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS=true` (default `"false"` in
 * `wrangler.toml`) so deploying before `docs.ontologiql.com` DNS + certs are
 * live never takes `docs.clawql.com` down.
 */
const PAGES_HOST = "clawql-docs-astro.pages.dev";
const LEGACY_DOCS_HOST = "docs.clawql.com";
const CANONICAL_DOCS_ORIGIN = "https://docs.ontologiql.com";

export function isOntologiqlRedirectsEnabled(env) {
  const raw = env?.CLAWQL_ENABLE_ONTOLOGIQL_REDIRECTS?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

export function legacyDocsHostRedirect(url, env) {
  if (!isOntologiqlRedirectsEnabled(env)) return null;
  if (url.hostname.toLowerCase() !== LEGACY_DOCS_HOST) return null;
  return Response.redirect(`${CANONICAL_DOCS_ORIGIN}${url.pathname}${url.search}`, 308);
}

export default {
  async fetch(request, env = {}) {
    const incoming = new URL(request.url);
    const redirect = legacyDocsHostRedirect(incoming, env);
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
    // forward that onto the canonical production host.
    outHeaders.delete("X-Robots-Tag");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};
