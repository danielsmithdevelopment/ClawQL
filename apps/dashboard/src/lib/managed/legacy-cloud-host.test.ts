import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PRODUCT_CLOUD_ORIGIN } from "clawql-core";
import { describe, expect, it } from "vitest";

import { isKnownConsolePage, legacyCloudHostResponse } from "./legacy-cloud-host";

function pageRoutes(dir: string, prefix = ""): string[] {
  const routes: string[] = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) {
      routes.push(...pageRoutes(abs, `${prefix}/${name}`));
      continue;
    }
    if (name === "page.tsx") routes.push(prefix || "/");
  }
  return routes;
}

describe("legacy cloud.clawql.com host", () => {
  it("sends an old page link to the same page on the new address", () => {
    const res = legacyCloudHostResponse({
      host: "cloud.clawql.com",
      pathname: "/invite",
      search: "?token=abc",
    });
    expect(res).not.toBeNull();
    expect(res?.status).toBe(308);
    expect(res?.headers.get("location")).toBe(`${PRODUCT_CLOUD_ORIGIN}/invite?token=abc`);
  });

  it("returns 410 for an old API address and forwards nothing", () => {
    const res = legacyCloudHostResponse({
      host: "cloud.clawql.com",
      pathname: "/api/managed/keys",
      search: "?org=acme",
    });
    expect(res).not.toBeNull();
    expect(res?.status).toBe(410);
    expect(res?.headers.get("location")).toBeNull();
    expect(res?.headers.get("x-ontologiql-origin")).toBe(PRODUCT_CLOUD_ORIGIN);
  });

  it("returns 410 for an old /mcp address and forwards nothing", () => {
    const res = legacyCloudHostResponse({
      host: "cloud.clawql.com",
      pathname: "/mcp",
      search: "",
    });
    expect(res?.status).toBe(410);
    expect(res?.headers.get("location")).toBeNull();
  });

  it("returns 410 for old gateway and billing paths that are not pages", () => {
    for (const pathname of [
      "/v1",
      "/v1/chat/completions",
      "/events",
      "/graphql",
      "/credits",
      "/webhooks",
    ]) {
      const res = legacyCloudHostResponse({
        host: "cloud.clawql.com",
        pathname,
        search: "?key=secret",
      });
      expect(res?.status, pathname).toBe(410);
      expect(res?.headers.get("location"), pathname).toBeNull();
    }
  });

  it("returns 410 for a path that is not a known page", () => {
    const res = legacyCloudHostResponse({
      host: "cloud.clawql.com",
      pathname: "/not-a-console-page",
      search: "",
    });
    expect(res?.status).toBe(410);
    expect(res?.headers.get("location")).toBeNull();
  });

  it("treats every dashboard page route as a known page", () => {
    const appDir = fileURLToPath(new URL("../../app", import.meta.url));
    for (const route of pageRoutes(appDir)) {
      expect(isKnownConsolePage(route), route).toBe(true);
    }
  });

  it("leaves other hosts alone", () => {
    expect(
      legacyCloudHostResponse({
        host: "cloud.ontologiql.com",
        pathname: "/home",
        search: "",
      })
    ).toBeNull();
  });
});
