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
  if (isNetworkOnlyPath(url.pathname) || event.request.mode === "navigate") {
    event.respondWith(fetch(event.request));
    return;
  }
  event.respondWith(fetch(event.request));
});
