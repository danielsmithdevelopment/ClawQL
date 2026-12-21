import { describe, expect, it } from "vitest";
import {
  GLIMMER_MODEL_ID,
  MISTRAL5_LICENSE_RESTRICTION,
  MISTRAL5_NANO_MODEL_ID,
  QWEN4_MODEL_ID,
  recommendLocalModel,
  selectGlimmerCheckpoint,
} from "./catalog.js";
import {
  blackwellGpu,
  h100Gpu,
  laptop16Gb,
  macBook32Gb,
  nvidia24GbPreBlackwell,
} from "./hardware.fixtures.js";

describe("recommendLocalModel", () => {
  it("recommends Qwen4 on a 16GB laptop and does not mark Glimmer or Mistral eligible", () => {
    const rec = recommendLocalModel(laptop16Gb);
    expect(rec.modelId).toBe(QWEN4_MODEL_ID);
    expect(rec.runtime).toBe("llamacpp");
    expect(rec.checkpoint).toBe("Q4_K_M");
    expect(rec.glimmerEligible).toBe(false);
    expect(rec.glimmer).toBeNull();
    expect(rec.mistral5NanoEligible).toBe(false);
    expect(rec.mistral5Nano).toBeNull();
    expect(rec.reason).toMatch(/below the Muse Glimmer 1.5 floor/);
    expect(rec.reason).not.toMatch(/Mistral/);
  });

  it("defaults Qwen4 on a 32GB Apple Silicon MacBook and marks Glimmer eligible with INT4 metal", () => {
    const rec = recommendLocalModel(macBook32Gb);
    expect(rec.modelId).toBe(QWEN4_MODEL_ID);
    expect(rec.runtime).toBe("mlx");
    expect(rec.checkpoint).toBe("mlx-4bit");
    expect(rec.glimmerEligible).toBe(true);
    expect(rec.glimmer?.modelId).toBe(GLIMMER_MODEL_ID);
    expect(rec.glimmer?.checkpoint).toBe("INT4");
    expect(rec.glimmer?.reason).toMatch(/Metal/);
    expect(rec.mistral5NanoEligible).toBe(false);
    const glimmer = selectGlimmerCheckpoint(macBook32Gb);
    expect(glimmer.checkpoint).toBe("INT4");
    expect(glimmer.runtime).toBe("llamacpp");
  });

  it("keeps Qwen4 default on 24GB NVIDIA pre-Blackwell and selects INT4 for Glimmer", () => {
    const rec = recommendLocalModel(nvidia24GbPreBlackwell);
    expect(rec.modelId).toBe(QWEN4_MODEL_ID);
    expect(rec.checkpoint).toBe("Q4_K_M");
    expect(rec.glimmerEligible).toBe(true);
    expect(rec.glimmer?.checkpoint).toBe("INT4");
    expect(rec.glimmer?.quant).toBe("INT4");
    expect(rec.mistral5NanoEligible).toBe(false);
  });

  it("selects NVFP4 Glimmer checkpoint on Blackwell while still defaulting Qwen4", () => {
    const rec = recommendLocalModel(blackwellGpu);
    expect(rec.modelId).toBe(QWEN4_MODEL_ID);
    expect(rec.glimmerEligible).toBe(true);
    expect(rec.glimmer?.checkpoint).toBe("NVFP4");
    expect(rec.glimmer?.quant).toBe("NVFP4");
    expect(rec.mistral5NanoEligible).toBe(false);
  });

  it("marks Mistral 5 Nano eligible on H100-class hardware without making it the default", () => {
    const rec = recommendLocalModel(h100Gpu);
    expect(rec.modelId).toBe(QWEN4_MODEL_ID);
    expect(rec.modelId).not.toBe(MISTRAL5_NANO_MODEL_ID);
    expect(rec.glimmerEligible).toBe(true);
    expect(rec.glimmer?.checkpoint).toBe("INT4");
    expect(rec.mistral5NanoEligible).toBe(true);
    expect(rec.mistral5Nano?.modelId).toBe(MISTRAL5_NANO_MODEL_ID);
    expect(rec.mistral5Nano?.licenseRestriction).toBe(MISTRAL5_LICENSE_RESTRICTION);
    expect(rec.reason).toContain(MISTRAL5_LICENSE_RESTRICTION);
    expect(rec.reason).toMatch(/not the default/);
  });
});
