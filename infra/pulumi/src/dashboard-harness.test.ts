import { describe, expect, it } from "vitest";

import { assertNoDashboardHarnessFlags } from "./dashboard-harness.js";

describe("assertNoDashboardHarnessFlags (V1)", () => {
  it("allows unset / falsy flags", () => {
    expect(() =>
      assertNoDashboardHarnessFlags({
        CLAWQL_E2E_HARNESS: "0",
        CLAWQL_MANAGED_AUTH_MOCK: undefined,
      })
    ).not.toThrow();
  });

  it("refuses CLAWQL_E2E_HARNESS=1", () => {
    expect(() => assertNoDashboardHarnessFlags({ CLAWQL_E2E_HARNESS: "1" })).toThrow(
      /CLAWQL_E2E_HARNESS/
    );
  });

  it("refuses CLAWQL_MANAGED_AUTH_MOCK and desktop fixture", () => {
    expect(() =>
      assertNoDashboardHarnessFlags({ CLAWQL_MANAGED_AUTH_MOCK: "true" }, "helm")
    ).toThrow(/MANAGED_AUTH_MOCK/);
    expect(() => assertNoDashboardHarnessFlags({ CLAWQL_DESKTOP_MANAGED_FIXTURE: "on" })).toThrow(
      /DESKTOP_MANAGED_FIXTURE/
    );
  });
});
