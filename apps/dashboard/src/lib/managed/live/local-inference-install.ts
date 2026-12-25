/**
 * One install command from the hardware selection. Does not list manuals.
 * Default model is Qwen4-35B-A3B. Glimmer is a memory-gated step-up.
 * Mistral 5 Nano stays off the laptop path.
 */

import { PRODUCT_CLOUD_ORIGIN } from "clawql-core/product-identity";

export type LocalInferenceInstallSelection = {
  readonly platform: string | null;
  readonly memoryBytes: number | null;
  readonly gpuModel: string | null;
  readonly consoleOrigin: string;
};

export type LocalInferenceInstallPlan = {
  readonly model: string;
  readonly memoryFloorGb: number;
  readonly runtime: "mlx" | "llamacpp" | "vllm";
  readonly checkpoint: string;
  readonly glimmerEligible: boolean;
  readonly command: string;
};

const GIB = 1024 * 1024 * 1024;
const QWEN4_FLOOR_GB = 8;
const GLIMMER_MAC_FLOOR_BYTES = 31 * GIB;
const GLIMMER_VRAM_FLOOR_BYTES = 23 * GIB;

function memoryGb(bytes: number | null): number | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  return bytes / GIB;
}

function looksAppleSilicon(platform: string | null, gpuModel: string | null): boolean {
  const p = (platform ?? "").toLowerCase();
  const g = (gpuModel ?? "").toLowerCase();
  return p.includes("mac") || p.includes("darwin") || g.includes("apple") || /\bm[1-9]\b/.test(g);
}

function looksBlackwell(gpuModel: string | null): boolean {
  const g = (gpuModel ?? "").toLowerCase();
  return /rtx\s*50|blackwell|b200|gb200|sm_?12/.test(g);
}

export function planLocalInferenceInstall(
  selection: LocalInferenceInstallSelection
): LocalInferenceInstallPlan {
  const apple = looksAppleSilicon(selection.platform, selection.gpuModel);
  const bytes = selection.memoryBytes;
  const glimmerEligible = apple
    ? bytes != null && bytes >= GLIMMER_MAC_FLOOR_BYTES
    : bytes != null && bytes >= GLIMMER_VRAM_FLOOR_BYTES;
  const runtime = apple ? "mlx" : "llamacpp";
  const checkpoint = apple ? "mlx-4bit" : "Q4_K_M";
  const origin = selection.consoleOrigin.replace(/\/$/, "") || PRODUCT_CLOUD_ORIGIN;
  const command = [
    "clawql inference local-setup",
    `CLAWQL_INFERENCE_CORS_ORIGIN=${origin} clawql inference serve`,
  ].join(" && ");

  return {
    model: "qwen4-35b-a3b",
    memoryFloorGb: QWEN4_FLOOR_GB,
    runtime,
    checkpoint,
    glimmerEligible,
    command,
  };
}
