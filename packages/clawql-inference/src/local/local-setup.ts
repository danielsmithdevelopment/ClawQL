/**
 * One-command local inference setup: probe hardware, select a checkpoint, print the plan.
 * Pull/start is best-effort and never claims success when a runtime binary is missing.
 */

import { spawn, spawnSync } from "node:child_process";
import { PRODUCT_CLOUD_ORIGIN } from "clawql-core/product-identity";
import { Effect } from "effect";
import {
  recommendLocalModel,
  type LocalModelRecommendation,
  type LocalRuntime,
} from "./catalog.js";
import {
  defaultHardwareProbeFns,
  probeHardwareEffect,
  type HardwareProbeFns,
  type LocalHardware,
} from "./hardware.js";

export const DEFAULT_PUBLIC_APP_ORIGIN = PRODUCT_CLOUD_ORIGIN;
export const LOCAL_INFERENCE_BIND_HOST = "127.0.0.1";

export type LocalSetupOptions = {
  dryRun?: boolean;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
  probe?: HardwareProbeFns;
  hardware?: LocalHardware;
  commandExists?: (bin: string) => boolean;
  log?: (line: string) => void;
  spawnKeepAwake?: boolean;
};

export type LocalSetupPlan = {
  hardware: LocalHardware;
  recommendation: LocalModelRecommendation;
  corsOrigin: string;
  bindHost: string;
  sleepGuidance: string;
  runtimeBinary: string;
  runtimePresent: boolean;
  installCommands: string[];
  startCommands: string[];
  inferenceBindCommands: string[];
  text: string;
};

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function resolvePublicAppOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CLAWQL_PUBLIC_APP_ORIGIN?.trim();
  if (raw) return raw.replace(/\/$/, "");
  const hosted = env.CLAWQL_MANAGED_MULTI_TENANT?.trim() === "1";
  const consoleOrigin = env.CLAWQL_CONSOLE_ORIGIN?.trim();
  if (hosted && consoleOrigin) return consoleOrigin.replace(/\/$/, "");
  return DEFAULT_PUBLIC_APP_ORIGIN;
}

export function sleepGuidanceForOs(os: string): string {
  if (os === "darwin") {
    return "Keep this workstation awake with: caffeinate -dims";
  }
  if (os === "linux") {
    return 'Keep this workstation awake with: systemd-inhibit --what=sleep:idle --who=clawql --why="local inference" --mode=block sleep infinity';
  }
  return "Keep this workstation awake with the OS sleep inhibitor while local inference is running.";
}

export function runtimeBinaryFor(runtime: LocalRuntime): string {
  if (runtime === "mlx") return "mlx_lm.server";
  if (runtime === "vllm") return "vllm";
  if (runtime === "muse") return "muse-inference";
  return "llama-server";
}

function defaultCommandExists(bin: string): boolean {
  const result = spawnSync(bin, ["--help"], {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
  });
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") {
    return false;
  }
  return result.error == null || result.status === 0 || result.status === 1;
}

export function installCommandsFor(runtime: LocalRuntime, os: string): string[] {
  if (runtime === "mlx") {
    return ["python3 -m pip install mlx-lm"];
  }
  if (runtime === "vllm") {
    return ["python3 -m pip install vllm"];
  }
  if (runtime === "muse") {
    return [
      "muse-inference is not a catalog runtime until its API is confirmed OpenAI-compatible. Use llama.cpp or vLLM for Glimmer.",
    ];
  }
  if (os === "darwin") {
    return ["brew install llama.cpp"];
  }
  return [
    "Install llama.cpp from https://github.com/ggml-org/llama.cpp so llama-server is on PATH",
  ];
}

export function startCommandsFor(recommendation: LocalModelRecommendation): string[] {
  const runtime = recommendation.runtime;
  const checkpoint = recommendation.checkpoint;
  const model = recommendation.modelId;
  if (runtime === "mlx") {
    return [
      `mlx_lm.server --model ${model} --host ${LOCAL_INFERENCE_BIND_HOST} --port 8082`,
      `# checkpoint/quant: ${checkpoint}`,
    ];
  }
  if (runtime === "vllm") {
    return [
      `vllm serve ${model} --host ${LOCAL_INFERENCE_BIND_HOST} --port 8001`,
      `# checkpoint/quant: ${checkpoint}`,
    ];
  }
  if (runtime === "muse") {
    return [
      "# muse-inference is not selected until its API is confirmed OpenAI-compatible",
      "llama-server --host 127.0.0.1 --port 8081",
    ];
  }
  return [
    `llama-server --host ${LOCAL_INFERENCE_BIND_HOST} --port 8081  # model ${model} checkpoint ${checkpoint}`,
  ];
}

export function inferenceBindCommands(corsOrigin: string = DEFAULT_PUBLIC_APP_ORIGIN): string[] {
  return [
    `CLAWQL_INFERENCE_HOST=${LOCAL_INFERENCE_BIND_HOST} CLAWQL_INFERENCE_CORS_ORIGIN=${corsOrigin} clawql inference serve`,
    `# clawql-inference binds ${LOCAL_INFERENCE_BIND_HOST} by default`,
    `# After the mesh certificate is issued, set CLAWQL_INFERENCE_TLS_CERT and CLAWQL_INFERENCE_TLS_KEY and bind the tailnet address`,
  ];
}

export function formatLocalSetupPlan(plan: Omit<LocalSetupPlan, "text">): string {
  const rec = plan.recommendation;
  const hw = plan.hardware;
  const lines = [
    "ClawQL local inference setup",
    `OS: ${hw.os} (${hw.arch})`,
    `Memory bytes: ${hw.totalMemoryBytes}`,
    `Apple Silicon: ${hw.appleSilicon ? "yes" : "no"}`,
    `NVIDIA: ${hw.nvidia.present ? (hw.nvidia.name ?? "present") : "not detected"}`,
    hw.nvidia.computeCapability != null
      ? `NVIDIA compute capability: ${hw.nvidia.computeCapability}`
      : "NVIDIA compute capability: unknown",
    `AMD GPU: ${hw.amdGpu.present ? (hw.amdGpu.name ?? "present") : "not detected"}`,
    `Selected model: ${rec.modelId}`,
    `Runtime: ${rec.runtime}`,
    `Checkpoint: ${rec.checkpoint}`,
    `Quant: ${rec.quant}`,
    `Reason: ${rec.reason}`,
    `Memory floor bytes: ${rec.memoryFloorBytes}`,
    rec.glimmerEligible
      ? `Step-up eligible: ${rec.glimmer?.modelId} checkpoint ${rec.glimmer?.checkpoint} (not default)`
      : "Step-up Muse Glimmer 1.5: not eligible on this hardware",
    rec.mistral5NanoEligible
      ? `Server-tier eligible: ${rec.mistral5Nano?.modelId} (not default). License: ${rec.mistral5Nano?.licenseRestriction}`
      : null,
    rec.glimmerEligible ? (rec.glimmer?.reason ?? null) : null,
    `Bind host: ${plan.bindHost}`,
    `CORS origin: ${plan.corsOrigin}`,
    plan.sleepGuidance,
    `Runtime binary: ${plan.runtimeBinary} (${plan.runtimePresent ? "found" : "missing"})`,
  ].filter((line): line is string => Boolean(line));

  if (!plan.runtimePresent) {
    lines.push("Runtime binary is missing. Install and start with:");
    for (const cmd of plan.installCommands) lines.push(`  ${cmd}`);
    for (const cmd of plan.startCommands) lines.push(`  ${cmd}`);
  } else {
    lines.push("Start the selected runtime with:");
    for (const cmd of plan.startCommands) lines.push(`  ${cmd}`);
  }
  lines.push("Start clawql-inference on loopback:");
  for (const cmd of plan.inferenceBindCommands) lines.push(`  ${cmd}`);
  lines.push("Allow the Cloud app origin above. Do not use a wildcard CORS origin.");
  return lines.join("\n");
}

export function buildLocalSetupPlan(options: {
  hardware: LocalHardware;
  env?: NodeJS.ProcessEnv;
  commandExists?: (bin: string) => boolean;
}): LocalSetupPlan {
  const env = options.env ?? process.env;
  const recommendation = recommendLocalModel(options.hardware);
  const runtimeBinary = runtimeBinaryFor(recommendation.runtime);
  const commandExists = options.commandExists ?? defaultCommandExists;
  const runtimePresent = commandExists(runtimeBinary);
  const corsOrigin = resolvePublicAppOrigin(env);
  const sleepGuidance = sleepGuidanceForOs(options.hardware.os);
  const installCommands = installCommandsFor(recommendation.runtime, options.hardware.os);
  const startCommands = startCommandsFor(recommendation);
  const bindCommands = inferenceBindCommands(corsOrigin);
  const base = {
    hardware: options.hardware,
    recommendation,
    corsOrigin,
    bindHost: LOCAL_INFERENCE_BIND_HOST,
    sleepGuidance,
    runtimeBinary,
    runtimePresent,
    installCommands,
    startCommands,
    inferenceBindCommands: bindCommands,
  };
  return { ...base, text: formatLocalSetupPlan(base) };
}

function maybeSpawnCaffeinate(osName: string, enabled: boolean): void {
  if (!enabled || osName !== "darwin") return;
  try {
    const child = spawn("caffeinate", ["-dims"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    // Guidance is already printed; missing caffeinate is not a setup failure.
  }
}

async function runLocalSetupImpl(options: LocalSetupOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const hardware =
    options.hardware ??
    (await Effect.runPromise(probeHardwareEffect(options.probe ?? defaultHardwareProbeFns())));
  const plan = buildLocalSetupPlan({
    hardware,
    env,
    commandExists: options.commandExists,
  });

  if (options.json) {
    log(
      JSON.stringify(
        {
          hardware: plan.hardware,
          recommendation: plan.recommendation,
          corsOrigin: plan.corsOrigin,
          bindHost: plan.bindHost,
          sleepGuidance: plan.sleepGuidance,
          runtimeBinary: plan.runtimeBinary,
          runtimePresent: plan.runtimePresent,
          installCommands: plan.installCommands,
          startCommands: plan.startCommands,
          inferenceBindCommands: plan.inferenceBindCommands,
        },
        null,
        2
      )
    );
  } else {
    log(plan.text);
  }

  if (options.dryRun) {
    return 0;
  }

  maybeSpawnCaffeinate(hardware.os, options.spawnKeepAwake !== false);

  if (!plan.runtimePresent) {
    log("Runtime is not installed. Run the install and start commands above.");
    return 0;
  }

  log(
    "Runtime binary is present. Pull/start remains operator-driven; this command does not download model weights."
  );
  log(`Point clawql-inference at the local runtime and bind ${LOCAL_INFERENCE_BIND_HOST}.`);
  return 0;
}

export function runLocalSetupEffect(options: LocalSetupOptions = {}): Effect.Effect<number, Error> {
  return Effect.tryPromise({
    try: () => runLocalSetupImpl(options),
    catch: asError,
  });
}

/** Promise façade — prefer {@link runLocalSetupEffect}. */
export async function runLocalSetup(options: LocalSetupOptions = {}): Promise<number> {
  return Effect.runPromise(runLocalSetupEffect(options));
}
