/**
 * Local model catalog. Checkpoint and runtime are derived from hardware.
 */

import { Effect } from "effect";
import {
  GlimmerMacMemoryFloorBytes,
  GlimmerVramFloorBytes,
  isBlackwellOrNewerNvidia,
  isH100ClassGpu,
  meetsGlimmerMemoryFloor,
  Qwen4MemoryFloorBytes,
  type LocalHardware,
} from "./hardware.js";

export const QWEN4_MODEL_ID = "qwen4-35b-a3b";
export const GLIMMER_MODEL_ID = "muse-glimmer-1.5";
export const MISTRAL5_NANO_MODEL_ID = "mistral-5-nano";

export const MISTRAL5_LICENSE_RESTRICTION =
  "Mistral 5 Ecosystem Open-Weight License, restricted commercial use";

export const GLIMMER_ENGINE_NOTE =
  "Some Muse Glimmer 1.5 features need llama.cpp or vLLM engine patches. muse-inference is OpenAI-compatible at http://127.0.0.1:8000/v1 and is a valid runtime option; llama.cpp and vLLM remain valid catalog runtimes.";

export type LocalRuntime = "llamacpp" | "mlx" | "vllm" | "muse";

export type LocalCheckpointSelection = {
  modelId: string;
  runtime: LocalRuntime;
  checkpoint: string;
  quant: string;
  reason: string;
  memoryFloorBytes: number;
};

export type LocalModelRecommendation = LocalCheckpointSelection & {
  glimmerEligible: boolean;
  glimmer: LocalCheckpointSelection | null;
  mistral5NanoEligible: boolean;
  mistral5Nano: (LocalCheckpointSelection & { licenseRestriction: string }) | null;
};

export function selectGlimmerCheckpoint(hardware: LocalHardware): LocalCheckpointSelection {
  if (hardware.appleSilicon) {
    return {
      modelId: GLIMMER_MODEL_ID,
      runtime: "llamacpp",
      checkpoint: "INT4",
      quant: "INT4",
      reason:
        "Apple Silicon Glimmer checkpoint is INT4 with the Metal backend. " + GLIMMER_ENGINE_NOTE,
      memoryFloorBytes: GlimmerMacMemoryFloorBytes,
    };
  }
  if (isBlackwellOrNewerNvidia(hardware)) {
    return {
      modelId: GLIMMER_MODEL_ID,
      runtime: "vllm",
      checkpoint: "NVFP4",
      quant: "NVFP4",
      reason:
        "NVIDIA compute capability 12.x / SM120 uses the NVFP4 Glimmer checkpoint. " +
        GLIMMER_ENGINE_NOTE,
      memoryFloorBytes: GlimmerVramFloorBytes,
    };
  }
  return {
    modelId: GLIMMER_MODEL_ID,
    runtime: hardware.nvidia.present ? "vllm" : "llamacpp",
    checkpoint: "INT4",
    quant: "INT4",
    reason:
      "Glimmer uses INT4 on pre-Blackwell NVIDIA, AMD, Intel, and CPU. " + GLIMMER_ENGINE_NOTE,
    memoryFloorBytes: hardware.appleSilicon ? GlimmerMacMemoryFloorBytes : GlimmerVramFloorBytes,
  };
}

export function selectQwen4Checkpoint(hardware: LocalHardware): LocalCheckpointSelection {
  if (hardware.appleSilicon) {
    return {
      modelId: QWEN4_MODEL_ID,
      runtime: "mlx",
      checkpoint: "mlx-4bit",
      quant: "mlx-4bit",
      reason:
        "Default local model is Qwen4-35B-A3B (MoE, ~35B total / ~3.8B active, Apache 2.0) on the laptop path. Apple Silicon uses MLX 4bit when MLX is the runtime.",
      memoryFloorBytes: Qwen4MemoryFloorBytes,
    };
  }
  return {
    modelId: QWEN4_MODEL_ID,
    runtime: "llamacpp",
    checkpoint: "Q4_K_M",
    quant: "Q4_K_M",
    reason:
      "Default local model is Qwen4-35B-A3B (MoE, ~35B total / ~3.8B active, Apache 2.0) on the laptop path. Modest RAM uses GGUF Q4_K_M with llama.cpp.",
    memoryFloorBytes: Qwen4MemoryFloorBytes,
  };
}

function selectMistral5Nano(hardware: LocalHardware): LocalCheckpointSelection & {
  licenseRestriction: string;
} {
  const quant = isBlackwellOrNewerNvidia(hardware) ? "NVFP4" : "INT4";
  return {
    modelId: MISTRAL5_NANO_MODEL_ID,
    runtime: "vllm",
    checkpoint: quant,
    quant,
    reason:
      "Mistral 5 Nano is a server-tier model for a single H100/H200-class GPU. It is never the laptop default.",
    memoryFloorBytes: 80 * 1024 ** 3,
    licenseRestriction: MISTRAL5_LICENSE_RESTRICTION,
  };
}

export function recommendLocalModel(hardware: LocalHardware): LocalModelRecommendation {
  const qwen = selectQwen4Checkpoint(hardware);
  const glimmerEligible = meetsGlimmerMemoryFloor(hardware);
  const mistral5NanoEligible = isH100ClassGpu(hardware);
  const glimmer = glimmerEligible ? selectGlimmerCheckpoint(hardware) : null;
  const mistral5Nano = mistral5NanoEligible ? selectMistral5Nano(hardware) : null;

  let reason = qwen.reason;
  if (!glimmerEligible) {
    reason += " Memory is below the Muse Glimmer 1.5 floor (24 GB VRAM or 32 GB Mac memory).";
  } else {
    reason +=
      " Muse Glimmer 1.5 (30B dense, Apache 2.0) is eligible as a step-up and is not the default.";
  }
  if (mistral5NanoEligible) {
    reason += ` Mistral 5 Nano is eligible on this H100-class GPU and is not the default. License: ${MISTRAL5_LICENSE_RESTRICTION}.`;
  }

  return {
    ...qwen,
    reason,
    glimmerEligible,
    glimmer,
    mistral5NanoEligible,
    mistral5Nano,
  };
}

export function recommendLocalModelEffect(
  hardware: LocalHardware
): Effect.Effect<LocalModelRecommendation> {
  return Effect.sync(() => recommendLocalModel(hardware));
}
