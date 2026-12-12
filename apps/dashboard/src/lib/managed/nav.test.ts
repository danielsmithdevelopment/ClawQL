import { describe, expect, it } from "vitest";

import {
  isManagedNavActive,
  MANAGED_NAV_HIDDEN_UNTIL_READY,
  MANAGED_PRIMARY_NAV,
  MANAGED_SECONDARY_NAV,
  withReviewBadge,
} from "./nav";

describe("managed nav", () => {
  it("marks every primary and secondary nav item as implemented", () => {
    const all = [...MANAGED_PRIMARY_NAV, ...MANAGED_SECONDARY_NAV];
    expect(all.every((i) => i.implemented)).toBe(true);
    expect(all.find((i) => i.href === "/review")?.badge).toBeUndefined();
  });

  it("hides Gateway and Automations from launch primary nav", () => {
    const hrefs = MANAGED_PRIMARY_NAV.map((i) => i.href);
    expect(hrefs).not.toContain("/gateway");
    expect(hrefs).not.toContain("/automations");
    expect(MANAGED_NAV_HIDDEN_UNTIL_READY).toEqual(["/gateway", "/automations"]);
  });

  it("applies a live review pending badge only when count > 0", () => {
    expect(withReviewBadge(MANAGED_PRIMARY_NAV, 0).find((i) => i.href === "/review")?.badge).toBeUndefined();
    expect(withReviewBadge(MANAGED_PRIMARY_NAV, 3).find((i) => i.href === "/review")?.badge).toBe(3);
  });

  it("matches active routes", () => {
    expect(isManagedNavActive("/", "/")).toBe(true);
    expect(isManagedNavActive("/connections", "/")).toBe(false);
    expect(isManagedNavActive("/connections", "/connections")).toBe(true);
    expect(isManagedNavActive("/usage", "/usage")).toBe(true);
  });
});
