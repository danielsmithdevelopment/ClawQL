/**
 * ClawQL managed console service worker.
 *
 * PWA scope is `/` because apps/dashboard serves the managed console at the
 * origin root (`/`, `/agent-chat`, `/review`, `/sessions`, `/audit`, …).
 * There is no `/app` prefix.
 *
 * Thread, approval, journal, and API data are network-only. This worker never
 * opens Cache Storage, so a stale approval screen cannot be served offline.
 */

const NETWORK_ONLY_PREFIXES = [
  "/api/",
  "/api/managed/agent-chat",
  "/agent-chat",
  "/review",
  "/sessions",
  "/audit",
  "/local-inference",
  "/api/managed/local-inference",
  "/devices",
  "/console/",
];

/**
 * Shown when a page cannot be reached. It is part of this script, not a cached
 * page, so it can never hold a thread, an approval or a name.
 */
const OFFLINE_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Ontologiql needs a network connection</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #eef0f4; color: #12182b; font: 16px/1.5 system-ui, sans-serif; }
      main { max-width: 28rem; padding: 1.5rem; }
      h1 { margin: 0 0 0.5rem; font-size: 1.25rem; }
      a { display: inline-block; padding: 0.625rem 1rem; border-radius: 0.5rem; background: #12182b; color: #fff; text-decoration: none; }
    </style>
  </head>
  <body>
    <main>
      <h1>Ontologiql needs a network connection</h1>
      <p>This page could not be loaded. Threads and approvals are not kept on this device. Check your network and try again.</p>
      <a href="">Try again</a>
    </main>
  </body>
</html>`;

function offlinePage() {
  return new Response(OFFLINE_PAGE, {
    status: 503,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}

function isNetworkOnlyPath(pathname) {
  if (pathname === "/api/managed/agent-chat" || pathname.startsWith("/api/managed/agent-chat/")) {
    return true;
  }
  return NETWORK_ONLY_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Leave cross-origin requests alone so a joined browser can call the
  // registered clawql-inference URL. Intercepting those fetches can turn a
  // reachable node into a generic network failure.
  if (url.origin !== self.location.origin) {
    return;
  }
  // Live console data and documents always go to the network. Do not cache.
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).catch(offlinePage));
    return;
  }
  if (isNetworkOnlyPath(url.pathname)) {
    event.respondWith(fetch(event.request));
    return;
  }
  event.respondWith(fetch(event.request));
});
