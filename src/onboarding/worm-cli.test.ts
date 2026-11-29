import { afterEach, describe, expect, it, vi } from "vitest";
import { runWormRepairDialect } from "./worm-cli.js";

describe("runWormRepairDialect S1 gates", () => {
  afterEach(() => {
    delete process.env.CLAWQL_HARNESS_ID;
    delete process.env.CLAWQL_IN_HARNESS;
    delete process.env.CLAWQL_OPERATOR_ID;
    vi.restoreAllMocks();
  });

  it("refuses inside an agent harness", async () => {
    process.env.CLAWQL_HARNESS_ID = "clawql-harness";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await runWormRepairDialect({ dryRun: true });
    expect(code).toBe(1);
    expect(err.mock.calls.some((c) => String(c[0]).includes("harness"))).toBe(true);
  });

  it("refuses when CLAWQL_IN_HARNESS=1", async () => {
    process.env.CLAWQL_IN_HARNESS = "1";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = await runWormRepairDialect({ dryRun: true });
    expect(code).toBe(1);
    expect(err.mock.calls.some((c) => String(c[0]).includes("harness"))).toBe(true);
  });
});
