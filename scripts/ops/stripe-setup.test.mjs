import { describe, expect, it } from "vitest";
import { assertKeyMode, parseArgs, runStripeSetup } from "./stripe-setup.mjs";

describe("stripe-setup", () => {
  it("defaults to preview", async () => {
    const result = await runStripeSetup([]);
    expect(result.code).toBe(0);
    expect(result.output).toMatch(/Preview only/);
    expect(result.output).toMatch(/no paid plans|creates nothing|Preview only/i);
    expect(result.output).not.toMatch(/Ontologiql Pro/);
  });

  it("refuses live keys without --live", () => {
    expect(() => assertKeyMode("sk_live_example", false)).toThrow(/without --live/);
  });

  it("creates nothing when the price file has no paid plans", async () => {
    const result = await runStripeSetup(["--apply"], { STRIPE_SECRET_KEY: "sk_test_dummy" });
    expect(result.code).toBe(0);
    expect(result.output).toMatch(/no paid plans|creates nothing/i);
  });

  it("parses --live and --apply", () => {
    expect(parseArgs(["--live", "--apply"])).toEqual({ live: true, apply: true, help: false });
  });
});
