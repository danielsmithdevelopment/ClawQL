/**
 * Managed dashboard PWA install surface.
 *
 * Scope is `/` because the managed console routes live at the origin root
 * (`/agent-chat`, `/review`, `/sessions`, `/audit` rewritten to `/console/audit`).
 * There is no `/app` mount on apps/dashboard.
 */

export const MANAGED_PWA_MANIFEST_HREF = "/manifest.webmanifest";
export const MANAGED_PWA_SW_HREF = "/sw.js";
export const MANAGED_PWA_SCOPE = "/";
export const MANAGED_PWA_START_URL = "/";

/** Paths the service worker must fetch from the network and never cache. */
export const MANAGED_PWA_NETWORK_ONLY_PATHS = [
  "/api/managed/agent-chat",
  "/agent-chat",
  "/review",
  "/sessions",
  "/audit",
  "/local-inference",
  "/api/managed/local-inference",
  "/devices",
] as const;
