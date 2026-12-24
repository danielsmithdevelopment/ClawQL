import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { entitlementsFromPlan } from "./entitlements.js";
import { checkEntitlementLimit } from "./limits.js";
import type { MonthlyUsage } from "./usage.js";

const env = {
  CLAWQL_PRICE_FILE: fileURLToPath(new URL("./stripe-prices.test.json", import.meta.url)),
};

describe("entitlement limits", () => {
  const entitlements = entitlementsFromPlan("clock-small", env);
  const baseUsage: MonthlyUsage = {
    month: "2026-07",
    tenantId: "t1",
    planId: "clock-small",
    inferenceCalls: 4,
    documents: 0,
    memoryMbPeak: 0,
    memoryMbStored: 0,
  };

  it("allows usage under limit", () => {
    const result = checkEntitlementLimit({
      entitlements,
      usage: baseUsage,
      resource: "inference_calls",
    });
    expect(result.allowed).toBe(true);
  });

  it("blocks usage at limit", () => {
    const result = checkEntitlementLimit({
      entitlements,
      usage: { ...baseUsage, inferenceCalls: 5 },
      resource: "inference_calls",
    });
    expect(result.allowed).toBe(false);
  });

  it("internal plan has no invented numeric cap", () => {
    const internal = entitlementsFromPlan("internal", {});
    const result = checkEntitlementLimit({
      entitlements: internal,
      usage: { ...baseUsage, inferenceCalls: 1_000_000 },
      resource: "inference_calls",
    });
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBeNull();
  });
});
