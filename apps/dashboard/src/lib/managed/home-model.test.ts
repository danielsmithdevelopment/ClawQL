import { describe, expect, it } from "vitest";

import type { ReviewItem } from "@/lib/managed/fixtures-ops";
import {
  auditChainStatusCopy,
  buildNeedsYouItems,
  NEEDS_YOU_EMPTY,
  reviewItemHref,
  spendVsForecastFromUsage,
} from "@/lib/managed/home-model";

const sampleReview: ReviewItem = {
  id: "rev_change",
  kind: "change",
  kindLabel: "CHANGE",
  title: "Change a contract's value",
  badge: "MEDIUM risk",
  badgeTone: "warn",
  listMeta: "legal-ops agent, for Priya Shah",
  statusLine: "Expires in 11 min",
  statusTone: "danger",
};

describe("home-model Needs you", () => {
  it("empty queue uses exact empty-state copy", () => {
    expect(buildNeedsYouItems([])).toEqual([]);
    expect(NEEDS_YOU_EMPTY).toBe("Nothing waiting on you.");
  });

  it("links each item straight to the corresponding Review item", () => {
    const items = buildNeedsYouItems([sampleReview]);
    expect(items).toHaveLength(1);
    expect(items[0]!.href).toBe(reviewItemHref("rev_change"));
    expect(items[0]!.href).toBe("/review?item=rev_change");
    expect(items[0]!.title).toBe(sampleReview.title);
  });
});

describe("home-model spend vs forecast", () => {
  it("matches Usage page percentage math and labels from the same snapshot fields", () => {
    const usage = {
      monthSpent: 1284,
      monthBudget: 3000,
      forecast: 7800,
      forecastNote: "At this pace you'll pass the budget around Oct 11.",
    };
    const spend = spendVsForecastFromUsage(usage);
    expect(spend.budgetPct).toBe(
      Math.round((usage.monthSpent / Math.max(usage.monthBudget, 1)) * 100)
    );
    expect(spend.spentLabel).toBe("$1,284");
    expect(spend.forecastLabel).toBe("About $7,800");
    expect(spend.budgetLabel).toBe("$3,000");
    expect(spend.forecastNote).toBe(usage.forecastNote);
    expect(spend.summaryLabel).toContain("$1,284");
    expect(spend.summaryLabel).toContain("About $7,800");
  });

  it("handles zero spend/forecast without inventing numbers", () => {
    const spend = spendVsForecastFromUsage({
      monthSpent: 0,
      monthBudget: 0,
      forecast: 0,
      forecastNote: "No usage data yet.",
    });
    expect(spend.budgetPct).toBe(0);
    expect(spend.forecastLabel).toBe("No forecast yet");
    expect(spend.summaryLabel).toBe("No spend yet");
  });
});

describe("home-model audit chain copy", () => {
  it("shows integrity verified only with a real verification timestamp", () => {
    const copy = auditChainStatusCopy({
      status: "verified",
      verifiedAt: "2026-05-01T12:34:56.000Z",
      entries: 3,
      latestRoot: "abcd…ef01",
    });
    expect(copy.showVerified).toBe(true);
    expect(copy.tone).toBe("ok");
    expect(copy.label).toContain("Integrity verified");
    expect(copy.label).not.toMatch(/tamper-proof/i);
    expect(copy.label).toContain("2026-05-01");
    expect(copy.label).toContain("3 entries");
  });

  it("reports failed verification honestly", () => {
    const copy = auditChainStatusCopy({
      status: "failed",
      verifiedAt: "2026-05-01T12:34:56.000Z",
      entries: 2,
      latestRoot: "dead…beef",
      detail: "hash mismatch at seq 2",
    });
    expect(copy.showVerified).toBe(false);
    expect(copy.tone).toBe("danger");
    expect(copy.label).toMatch(/Chain verification failed/i);
    expect(copy.label).toContain("hash mismatch");
  });

  it("reports unverified without a static green label", () => {
    const copy = auditChainStatusCopy({
      status: "unverified",
      verifiedAt: null,
      entries: 0,
      latestRoot: null,
      detail: "Demo fixture entries are not a verified hash chain.",
    });
    expect(copy.showVerified).toBe(false);
    expect(copy.tone).toBe("warn");
    expect(copy.label).not.toMatch(/^Integrity verified$/i);
    expect(copy.label).not.toMatch(/tamper-proof/i);
    expect(copy.label).toContain("not a verified hash chain");
  });
});
