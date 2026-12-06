/**
 * Reverse-proxy docs.clawql.com onto the Astro Cloudflare Pages project so
 * Pages Functions run under the production hostname without a Zone DNS Edit
 * token. Rewrites absolute pages.dev hosts in hop-by-hop headers and in
 * PAYMENT-REQUIRED / JSON bodies so scanners see docs.clawql.com.
 */
const PAGES_HOST = "clawql-docs-astro.pages.dev";

function rewriteHost(value, fromHost, toHost) {
  if (!value || !value.includes(fromHost)) return value;
  return value.split(fromHost).join(toHost);
}

function rewriteBase64JsonHost(value, fromHost, toHost) {
  if (!value) return value;
  try {
    const decoded = atob(value.trim());
    if (!decoded.includes(fromHost)) return value;
    return btoa(rewriteHost(decoded, fromHost, toHost));
  } catch {
    return rewriteHost(value, fromHost, toHost);
  }
}

function rewriteHeaders(headers, fromHost, toHost) {
  const out = new Headers(headers);
  for (const key of ["Location", "Link", "Content-Location", "Refresh"]) {
    const cur = out.get(key);
    if (cur && cur.includes(fromHost)) {
      out.set(key, rewriteHost(cur, fromHost, toHost));
    }
  }
  // Case-insensitive lookup for payment challenge headers.
  for (const [key, cur] of out.entries()) {
    const lower = key.toLowerCase();
    if (lower === "payment-required" || lower === "www-authenticate") {
      if (cur.includes(fromHost) || /^[A-Za-z0-9+/=]+$/.test(cur.trim())) {
        const next =
          lower === "payment-required"
            ? rewriteBase64JsonHost(cur, fromHost, toHost)
            : rewriteHost(cur, fromHost, toHost);
        if (next !== cur) out.set(key, next);
      }
    }
  }
  return out;
}

export default {
  async fetch(request) {
    const incoming = new URL(request.url);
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

    const outHeaders = rewriteHeaders(upstream.headers, PAGES_HOST, incoming.host);
    const contentType = (outHeaders.get("content-type") || "").toLowerCase();
    const rewriteBody =
      contentType.includes("application/json") ||
      contentType.includes("text/") ||
      contentType.includes("application/problem+json");

    if (!rewriteBody) {
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders,
      });
    }

    const text = await upstream.text();
    const rewritten = rewriteHost(text, PAGES_HOST, incoming.host);
    return new Response(rewritten, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  },
};
