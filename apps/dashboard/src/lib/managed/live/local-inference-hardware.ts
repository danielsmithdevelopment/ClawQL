/**
 * Hardware probe for local-inference onboarding.
 * Same-machine console measures the host. Hosted console accepts a
 * browser-reported probe and never invents a GPU model.
 */
import { execFile } from "node:child_process";
import { cpus, platform, totalmem } from "node:os";
import { promisify } from "node:util";

import { Effect } from "effect";

import {
  assertHostExecutionAllowed,
  isHostedExecutionBlockedError,
} from "@/lib/managed/live/hosted-execution-guard";
import type { LocalInferenceDetectRecord } from "@/lib/managed/live/local-inference-store";

const execFileAsync = promisify(execFile);

export const HOSTED_HARDWARE_PROBE_COMMAND =
  "nproc; grep MemTotal /proc/meminfo; nvidia-smi --query-gpu=name --format=csv,noheader";

export type BrowserHardwareReport = {
  readonly memoryBytes?: number | null;
  readonly cpuCount?: number | null;
  readonly platform?: string | null;
  readonly gpuModel?: string | null;
  readonly webgpu?: boolean | null;
};

export function consoleHostLooksLocal(hostHeader: string | null | undefined): boolean {
  const host = (hostHeader ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  const hostname = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

async function readNvidiaGpuModel(env: NodeJS.ProcessEnv): Promise<string | null> {
  assertHostExecutionAllowed("local-inference-hardware", env);
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name", "--format=csv,noheader"],
      { timeout: 2_000 }
    );
    const name = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return name || null;
  } catch (cause) {
    if (isHostedExecutionBlockedError(cause)) throw cause;
    return null;
  }
}

export const probeConsoleHostHardwareEffect = (
  env: NodeJS.ProcessEnv = process.env
): Effect.Effect<LocalInferenceDetectRecord, Error> =>
  Effect.tryPromise({
    try: async () => {
      assertHostExecutionAllowed("local-inference-hardware", env);
      const gpuModel = await readNvidiaGpuModel(env);
      return {
        source: "console-host" as const,
        at: new Date().toISOString(),
        memoryBytes: totalmem(),
        cpuCount: cpus().length,
        platform: platform(),
        gpuModel,
        webgpu: null,
      };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Accept only fields the browser actually reported. Drop invented GPU names. */
export function browserReportedHardware(report: BrowserHardwareReport): LocalInferenceDetectRecord {
  const gpu =
    typeof report.gpuModel === "string" && report.gpuModel.trim()
      ? report.gpuModel.trim().slice(0, 120)
      : null;
  return {
    source: "browser-reported",
    at: new Date().toISOString(),
    memoryBytes:
      typeof report.memoryBytes === "number" && Number.isFinite(report.memoryBytes)
        ? report.memoryBytes
        : null,
    cpuCount:
      typeof report.cpuCount === "number" && Number.isFinite(report.cpuCount)
        ? report.cpuCount
        : null,
    platform:
      typeof report.platform === "string" && report.platform.trim()
        ? report.platform.trim().slice(0, 80)
        : null,
    gpuModel: gpu,
    webgpu: typeof report.webgpu === "boolean" ? report.webgpu : null,
  };
}
