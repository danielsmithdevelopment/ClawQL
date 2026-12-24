import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MANAGED_NAV_HIDDEN_UNTIL_READY } from "./nav";
import {
  APPROVED_DISABLED_ACTION_REASONS,
  PAGE_UNAVAILABLE_COPY,
  scanDashboardSrcForUnfinishedControls,
} from "./unfinished-controls";

const dashboardSrc = join(import.meta.dirname, "../..");
const managedComponents = join(dashboardSrc, "components/managed");

function listPageFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...listPageFiles(path));
      continue;
    }
    if (name.endsWith("Page.tsx") || name.endsWith("/page.tsx") || name === "page.tsx") {
      out.push(path);
    }
  }
  return out;
}

function pageSourcesForRole(role: "admin" | "member"): { path: string; text: string }[] {
  const pages = [
    ...listPageFiles(managedComponents),
    ...listPageFiles(join(dashboardSrc, "app")),
  ];
  return pages.map((path) => {
    const text = readFileSync(path, "utf8");
    if (role === "member") {
      return {
        path,
        text: text
          .replace(/canInvite \? \([\s\S]*?\) : \(/g, "(")
          .replace(/memberReadOnly \?[\s\S]*?:/g, ""),
      };
    }
    return { path, text };
  });
}

describe("unfinished console controls scan", () => {
  it.each(["admin", "member"] as const)(
    "finds no unfinished control on any page as %s",
    (role) => {
      const findings: string[] = [];
      for (const page of pageSourcesForRole(role)) {
        if (/coming soon/i.test(page.text)) {
          findings.push(`${page.path}: coming soon`);
        }
        if (/not available yet/i.test(page.text)) {
          findings.push(`${page.path}: not available yet`);
        }
        const reasons = [...page.text.matchAll(/reason=\{?["']([^"']+)["']\}?/g)].map((m) => m[1]!);
        for (const reason of reasons) {
          if (
            page.text.includes("DisabledAction") &&
            !APPROVED_DISABLED_ACTION_REASONS.includes(reason)
          ) {
            findings.push(`${page.path}: DisabledAction reason ${reason}`);
          }
        }
      }
      expect(findings, findings.join("\n")).toEqual([]);
    },
  );

  it("direct URLs for hidden launch pages show the unavailable copy", () => {
    for (const href of MANAGED_NAV_HIDDEN_UNTIL_READY) {
      const route = join(dashboardSrc, "app", href.slice(1), "page.tsx");
      const text = readFileSync(route, "utf8");
      expect(text).toContain("UnavailableLaunchPage");
      expect(PAGE_UNAVAILABLE_COPY).toBe("This page is not available");
    }
    const unavailable = readFileSync(
      join(managedComponents, "UnavailableLaunchPage.tsx"),
      "utf8",
    );
    expect(unavailable).toContain(PAGE_UNAVAILABLE_COPY);
    expect(unavailable.toLowerCase()).not.toContain("coming soon");
  });

  it("ReviewPage cannot surface the unfinished review-action error", () => {
    const text = readFileSync(join(managedComponents, "ReviewPage.tsx"), "utf8");
    expect(text).not.toMatch(/This review action is coming soon/i);
    expect(text).not.toMatch(/coming soon/i);
  });

  it("dashboard src outside tests has no coming soon phrase", () => {
    const findings = scanDashboardSrcForUnfinishedControls(dashboardSrc);
    expect(findings.comingSoon, findings.comingSoon.join("\n")).toEqual([]);
    expect(findings.unapprovedDisabledReasons, findings.unapprovedDisabledReasons.join("\n")).toEqual(
      [],
    );
  });
});
