import { PRODUCT_CLOUD_ORIGIN } from "clawql-core";
import { describe, expect, it } from "vitest";

import { legacyCloudHostResponse } from "./legacy-cloud-host";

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
