import { describe, expect, it } from "vitest";
import {
  DEFAULT_STRIPE_CATALOG,
  ensureStripeCatalog,
  validateStripeCatalogEnv,
} from "./stripe-catalog-service.js";

describe("StripeCatalogService", () => {
  it("dry-run creates nothing while the production price file has no paid plans", async () => {
    const result = await ensureStripeCatalog({ dryRun: true }, {/* no STRIPE_SECRET_KEY */});
    expect(result.dryRun).toBe(true);
    expect(result.currency).toBe("usd");
    expect(result.plans).toEqual([]);
    expect(result.topUps).toEqual([]);
    expect(DEFAULT_STRIPE_CATALOG.plans).toEqual([]);
    expect(DEFAULT_STRIPE_CATALOG.topUps).toEqual([]);
  });

  it("dry-run can skip top-ups and meter", async () => {
    const result = await ensureStripeCatalog({
      dryRun: true,
      includeTopUps: false,
      includeMeter: false,
    });
    expect(result.topUps).toEqual([]);
    expect(result.envExports.every((l) => !l.includes("STRIPE_METER"))).toBe(true);
  });

  it("validateCatalogEnv does not require placeholder price ids when checkout is off", () => {
    const v = validateStripeCatalogEnv({ STRIPE_SECRET_KEY: "sk_test_x" });
    expect(v.ok).toBe(true);
  });

  it("live ensure fails without STRIPE_SECRET_KEY", async () => {
    await expect(ensureStripeCatalog({ dryRun: false }, {})).rejects.toMatchObject({
      name: expect.stringContaining("StripeNotConfigured"),
    });
  });
});
