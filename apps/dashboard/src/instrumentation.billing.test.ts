import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("dashboard boot starts cancelled-org retention", () => {
  it("registers the daily retention job from instrumentation", () => {
    const src = readFileSync(new URL("./instrumentation.ts", import.meta.url), "utf8");
    expect(src).toContain("startCancelledOrgRetentionDailyJob");
  });
});
