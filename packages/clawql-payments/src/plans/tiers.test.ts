import { describe, expect, it } from "vitest";
import { clawqlPlans, getPlanDefinition, isClawqlPlanId } from "./tiers.js";

describe("price-file plans", () => {
  it("production catalog has only the internal plan until T48", () => {
    expect(Object.keys(clawqlPlans({})).sort()).toEqual(["internal"]);
  });

  it("internal plan is not a checkout plan", () => {
    expect(getPlanDefinition("internal", {}).x402_enabled).toBe(false);
  });

  it("marks MCP executions unlimited on every catalog plan", () => {
    for (const plan of Object.values(clawqlPlans({}))) {
      expect(plan.mcp_executions_unlimited).toBe(true);
    }
  });

  it("validates plan ids against the price file", () => {
    expect(isClawqlPlanId("internal", {})).toBe(true);
    expect(isClawqlPlanId("pro", {})).toBe(false);
    expect(isClawqlPlanId("invalid", {})).toBe(false);
  });
});
