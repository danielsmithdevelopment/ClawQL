import { describe, expect, it } from "vitest";

import { planLocalInferenceInstall } from "./local-inference-install";

describe("planLocalInferenceInstall", () => {
  it("defaults a 16 GB laptop to Qwen4 and one local-setup command", () => {
    const plan = planLocalInferenceInstall({
      platform: "linux",
      memoryBytes: 16 * 1024 * 1024 * 1024,
      gpuModel: null,
      consoleOrigin: "https://cloud.ontologiql.com",
    });
    expect(plan.model).toBe("qwen4-35b-a3b");
    expect(plan.runtime).toBe("llamacpp");
    expect(plan.checkpoint).toBe("Q4_K_M");
    expect(plan.glimmerEligible).toBe(false);
    expect(plan.command).toContain("clawql inference local-setup");
    expect(plan.command).toContain("CLAWQL_INFERENCE_CORS_ORIGIN=https://cloud.ontologiql.com");
    expect(plan.command).not.toMatch(/mistral/i);
    expect(plan.command).not.toContain("*");
  });

  it("marks Glimmer eligible on a 32 GB Mac without making it the default", () => {
    const plan = planLocalInferenceInstall({
      platform: "darwin",
      memoryBytes: 32 * 1024 * 1024 * 1024,
      gpuModel: "Apple M4 Max",
      consoleOrigin: "https://cloud.ontologiql.com",
    });
    expect(plan.model).toBe("qwen4-35b-a3b");
    expect(plan.runtime).toBe("mlx");
    expect(plan.glimmerEligible).toBe(true);
  });
});
