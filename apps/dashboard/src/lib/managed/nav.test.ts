import { describe, expect, it } from "vitest";

import {
  isManagedNavActive,
  MANAGED_LAUNCH_INCLUDED_SURFACES,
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

  it("shows Agent Chat and Sessions; hides Gateway, Automations, and Skills", () => {
    const hrefs = MANAGED_PRIMARY_NAV.map((i) => i.href);
    expect(hrefs).toContain("/documents");
    expect(hrefs).toContain("/memory");
    expect(hrefs).toContain("/agent-chat");
    expect(hrefs).toContain("/sessions");
    expect(hrefs).not.toContain("/gateway");
    expect(hrefs).not.toContain("/automations");
    expect(hrefs).not.toContain("/skills");
    expect(MANAGED_SECONDARY_NAV.map((i) => i.href)).toContain("/settings");
    expect(MANAGED_NAV_HIDDEN_UNTIL_READY).toEqual(["/gateway", "/automations", "/skills"]);
    expect(MANAGED_NAV_HIDDEN_UNTIL_READY).not.toContain("/memory");
    expect(MANAGED_NAV_HIDDEN_UNTIL_READY).not.toContain("/sessions");
  });

  it("Usage plan Included copy only lists launch-ready surfaces", () => {
    expect(MANAGED_LAUNCH_INCLUDED_SURFACES).toBe(
      "Agent Chat, Sessions, Review, Documents, Memory, Devices, Audit, Connections, Team, Settings, Usage",
    );
    expect(MANAGED_LAUNCH_INCLUDED_SURFACES).not.toMatch(/Gateway|Skills|Automations/);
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
