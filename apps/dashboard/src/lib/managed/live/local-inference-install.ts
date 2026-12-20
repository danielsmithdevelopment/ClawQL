/**
 * One install command from the hardware selection. Does not list manuals.
 */

export type LocalInferenceInstallSelection = {
  readonly platform: string | null;
  readonly memoryBytes: number | null;
  readonly gpuModel: string | null;
  readonly consoleOrigin: string;
};

export type LocalInferenceInstallPlan = {
  readonly model: string;
  readonly memoryFloorGb: number;
  readonly runtime: "ollama";
  readonly command: string;
};

function memoryGb(bytes: number | null): number | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  return bytes / (1024 * 1024 * 1024);
}

export function planLocalInferenceInstall(
  selection: LocalInferenceInstallSelection,
): LocalInferenceInstallPlan {
  const gb = memoryGb(selection.memoryBytes);
  let model = "qwen2.5:3b";
  let memoryFloorGb = 8;
  if (gb != null && gb >= 32) {
    model = "qwen2.5:14b";
    memoryFloorGb = 32;
  } else if (gb != null && gb >= 16) {
    model = "qwen2.5:7b";
    memoryFloorGb = 16;
  } else if (gb != null && gb < 8) {
    model = "qwen2.5:1.5b";
    memoryFloorGb = 4;
  }

  const origin = selection.consoleOrigin.replace(/\/$/, "") || "https://cloud.clawql.com";
  const command = [
    `ollama pull ${model}`,
    `CLAWQL_INFERENCE_CORS_ORIGIN=${origin} npx --yes clawql@8.0.0 inference serve --port 8080`,
  ].join(" && ");

  return {
    model: `ollama/${model}`,
    memoryFloorGb,
    runtime: "ollama",
    command,
  };
}
