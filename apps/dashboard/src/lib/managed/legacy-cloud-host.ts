import { PRODUCT_CLOUD_ORIGIN } from "clawql-core/product-identity";

/** Previous managed console host. Kept only so old links can move. */
export const LEGACY_CLOUD_HOST = "cloud.clawql.com";

/**
 * Document pages on the console. Old-host requests for any other path return
 * 410 so a key or token is not sent through a redirect.
 */
export const KNOWN_CONSOLE_PAGES = new Set([
  "/",
  "/agent-chat",
  "/agent-chat/guest",
  "/agent-chat/setup",
  "/audit",
  "/auth/confirm",
  "/auth/reset",
  "/automations",
  "/connections",
  "/console/audit",
  "/devices",
  "/documents",
  "/gateway",
  "/invite",
  "/local-inference",
  "/local-inference/pair",
  "/login",
  "/memory",
  "/profile",
  "/review",
  "/secrets",
  "/sessions",
  "/settings",
  "/skills",
  "/team",
  "/usage",
]);

function hostnameFromHost(hostHeader: string): string {
  const host = hostHeader.split(",")[0]?.trim().toLowerCase() ?? "";
  return host.replace(/:\d+$/, "");
}

function normalizePagePath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname.replace(/\/+$/, "") || "/";
}

export function isKnownConsolePage(pathname: string): boolean {
  return KNOWN_CONSOLE_PAGES.has(normalizePagePath(pathname));
}

function goneResponse(): Response {
  return Response.json(
    {
      error: "gone",
      origin: PRODUCT_CLOUD_ORIGIN,
      message: `This address has moved to ${PRODUCT_CLOUD_ORIGIN}`,
    },
    {
      status: 410,
      headers: { "x-ontologiql-origin": PRODUCT_CLOUD_ORIGIN },
    }
  );
}

/**
 * Old `cloud.clawql.com` pages redirect to the same path on the new origin.
 * Every path that is not a known page returns 410 with the new address and
 * never redirects, so a key is not sent through a redirect.
 */
export function legacyCloudHostResponse(input: {
  readonly host: string;
  readonly pathname: string;
  readonly search: string;
}): Response | null {
  if (hostnameFromHost(input.host) !== LEGACY_CLOUD_HOST) return null;
  if (!isKnownConsolePage(input.pathname)) return goneResponse();
  const location = `${PRODUCT_CLOUD_ORIGIN}${input.pathname}${input.search}`;
  return Response.redirect(location, 308);
}
