import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetStripeApiBaseLogForTests,
  resolveStripeApiBase,
  StripeApiBaseRefusedError,
} from "./api-base.js";
import { createStripeClient } from "./client.js";

describe("resolveStripeApiBase", () => {
  afterEach(() => {
    resetStripeApiBaseLogForTests();
    vi.restoreAllMocks();
  });

  it("allows a test key outside production and logs the override host", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const url = resolveStripeApiBase(
      { NODE_ENV: "test", STRIPE_API_BASE: "http://127.0.0.1:12111" },
      "sk_test_throwaway"
    );
    expect(url?.origin).toBe("http://127.0.0.1:12111");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("http://127.0.0.1:12111"));
  });

  it("refuses the override for a live secret key", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() =>
      resolveStripeApiBase(
        { NODE_ENV: "test", STRIPE_API_BASE: "http://127.0.0.1:12111" },
        "sk_live_example"
      )
    ).toThrow(StripeApiBaseRefusedError);
  });

  it("refuses the override when NODE_ENV is production", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() =>
      createStripeClient({
        NODE_ENV: "production",
        STRIPE_SECRET_KEY: "sk_test_throwaway",
        STRIPE_API_BASE: "http://127.0.0.1:12111",
      })
    ).toThrow(/NODE_ENV=production/);
  });
});
