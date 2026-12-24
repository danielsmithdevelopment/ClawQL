import { PRODUCT_CLOUD_ORIGIN } from "clawql-core/product-identity";

/** Previous managed console host. Kept only so old links can move. */
export const LEGACY_CLOUD_HOST = "cloud.clawql.com";

function hostnameFromHost(hostHeader: string): string {
  const host = hostHeader.split(",")[0]?.trim().toLowerCase() ?? "";
  return host.replace(/:\d+$/, "");
}

function isApiOrMcpPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname === "/api" ||
    pathname.startsWith("/api/")
  );
}

/**
 * Old `cloud.clawql.com` pages redirect to the same path on the new origin.
 * `/api/*` and `/mcp` return 410 with the new address and never redirect,
 * so a key is not sent through a redirect.
 */
export function legacyCloudHostResponse(input: {
  readonly host: string;
  readonly pathname: string;
  readonly search: string;
}): Response | null {
  if (hostnameFromHost(input.host) !== LEGACY_CLOUD_HOST) return null;
  if (isApiOrMcpPath(input.pathname)) {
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
  const location = `${PRODUCT_CLOUD_ORIGIN}${input.pathname}${input.search}`;
  return Response.redirect(location, 308);
}
