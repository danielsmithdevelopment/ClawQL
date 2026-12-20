/**
 * Offline local-hardware probe for checkpoint selection.
 * GPU tools are optional; missing binaries never fail the probe.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import { Context, Effect, Layer } from "effect";

const execFileAsync = promisify(execFile);

export const GIB = 1024 ** 3;
/** Marketed 24 GB cards often report slightly under 24 GiB. */
export const GlimmerVramFloorBytes = 23 * GIB;
/** 32 GB unified-memory Macs can report a little under 32 GiB. */
export const GlimmerMacMemoryFloorBytes = 31 * GIB;
export const Qwen4MemoryFloorBytes = 8 * GIB;
export const H100ClassVramFloorBytes = 40 * GIB;

export type CommandResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
};

export type HardwareProbeFns = {
  osPlatform: () => string;
  osArch: () => string;
  totalMemoryBytes: () => number;
  runCommand: (file: string, args: readonly string[]) => Promise<CommandResult>;
};

export type NvidiaGpuInfo = {
  present: boolean;
  name: string | null;
  computeCapability: number | null;
  memoryBytes: number | null;
};

export type AmdGpuInfo = {
  present: boolean;
  name: string | null;
  memoryBytes: number | null;
};

export type LocalHardware = {
  os: string;
  arch: string;
  totalMemoryBytes: number;
  appleSilicon: boolean;
  nvidia: NvidiaGpuInfo;
  amdGpu: AmdGpuInfo;
};

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function emptyNvidia(): NvidiaGpuInfo {
  return { present: false, name: null, computeCapability: null, memoryBytes: null };
}

function emptyAmd(): AmdGpuInfo {
  return { present: false, name: null, memoryBytes: null };
}

export function parseComputeCapability(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = raw.trim().match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = match[2] ? Number.parseInt(match[2], 10) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return major + minor / 10;
}

export function isBlackwellOrNewerNvidia(hardware: LocalHardware): boolean {
  const cap = hardware.nvidia.computeCapability;
  return hardware.nvidia.present && cap !== null && cap >= 12;
}

export function isH100ClassGpu(hardware: LocalHardware): boolean {
  if (!hardware.nvidia.present) return false;
  const name = hardware.nvidia.name ?? "";
  if (/\bH100\b/i.test(name) || /\bH200\b/i.test(name)) return true;
  const cap = hardware.nvidia.computeCapability;
  const mem = hardware.nvidia.memoryBytes ?? 0;
  return cap !== null && cap >= 9 && cap < 10 && mem >= H100ClassVramFloorBytes;
}

export function meetsGlimmerMemoryFloor(hardware: LocalHardware): boolean {
  if (hardware.appleSilicon && hardware.totalMemoryBytes >= GlimmerMacMemoryFloorBytes) {
    return true;
  }
  if (
    hardware.nvidia.present &&
    hardware.nvidia.memoryBytes !== null &&
    hardware.nvidia.memoryBytes >= GlimmerVramFloorBytes
  ) {
    return true;
  }
  if (
    hardware.amdGpu.present &&
    hardware.amdGpu.memoryBytes !== null &&
    hardware.amdGpu.memoryBytes >= GlimmerVramFloorBytes
  ) {
    return true;
  }
  return false;
}

export function parseNvidiaSmiCsv(stdout: string): NvidiaGpuInfo {
  const line = stdout
    .split(/\r?\n/)
    .map((row) => row.trim())
    .find((row) => row.length > 0 && !/^name,/i.test(row));
  if (!line) return emptyNvidia();
  const parts = line.split(",").map((part) => part.trim());
  const name = parts[0] || null;
  if (!name) return emptyNvidia();
  const memoryRaw = parts[1] ?? "";
  const capRaw = parts[2] ?? "";
  const memoryMiB = Number.parseFloat(memoryRaw.replace(/[^\d.]/g, ""));
  const memoryBytes = Number.isFinite(memoryMiB) ? Math.round(memoryMiB * 1024 * 1024) : null;
  return {
    present: true,
    name,
    computeCapability: parseComputeCapability(capRaw),
    memoryBytes,
  };
}

export function parseAmdFromText(stdout: string): AmdGpuInfo {
  const lines = stdout.split(/\r?\n/).map((row) => row.trim());
  for (const line of lines) {
    if (!line) continue;
    if (/\b(AMD|ATI|Radeon)\b/i.test(line) && /\b(VGA|3D|Display|GPU|gfx)\b/i.test(line)) {
      return { present: true, name: line, memoryBytes: null };
    }
    if (/^Card series:/i.test(line) || /^GPU\[/i.test(line) || /\bRadeon\b/i.test(line)) {
      return { present: true, name: line.replace(/^Card series:\s*/i, ""), memoryBytes: null };
    }
  }
  return emptyAmd();
}

async function defaultRunCommand(file: string, args: readonly string[]): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(file, [...args], {
      timeout: 4000,
      encoding: "utf8",
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (cause) {
    const err = cause as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
    };
  }
}

export function defaultHardwareProbeFns(): HardwareProbeFns {
  return {
    osPlatform: () => os.platform(),
    osArch: () => os.arch(),
    totalMemoryBytes: () => os.totalmem(),
    runCommand: defaultRunCommand,
  };
}

async function probeNvidia(probe: HardwareProbeFns): Promise<NvidiaGpuInfo> {
  const withCap = await probe.runCommand("nvidia-smi", [
    "--query-gpu=name,memory.total,compute_cap",
    "--format=csv,noheader,nounits",
  ]);
  if (withCap.ok && withCap.stdout.trim()) {
    return parseNvidiaSmiCsv(withCap.stdout);
  }
  const withoutCap = await probe.runCommand("nvidia-smi", [
    "--query-gpu=name,memory.total",
    "--format=csv,noheader,nounits",
  ]);
  if (withoutCap.ok && withoutCap.stdout.trim()) {
    return parseNvidiaSmiCsv(withoutCap.stdout);
  }
  return emptyNvidia();
}

async function probeAmd(probe: HardwareProbeFns, platform: string): Promise<AmdGpuInfo> {
  const roc = await probe.runCommand("rocm-smi", ["--showproductname"]);
  if (roc.ok && roc.stdout.trim()) {
    const parsed = parseAmdFromText(roc.stdout);
    if (parsed.present) return parsed;
  }
  if (platform === "linux") {
    const lspci = await probe.runCommand("lspci", []);
    if (lspci.ok && lspci.stdout.trim()) {
      return parseAmdFromText(lspci.stdout);
    }
  }
  return emptyAmd();
}

async function probeHardwareImpl(probe: HardwareProbeFns): Promise<LocalHardware> {
  const platform = probe.osPlatform();
  const arch = probe.osArch();
  const totalMemoryBytes = probe.totalMemoryBytes();
  const appleSilicon = platform === "darwin" && (arch === "arm64" || arch === "aarch64");
  const [nvidia, amdGpu] = await Promise.all([probeNvidia(probe), probeAmd(probe, platform)]);
  return {
    os: platform,
    arch,
    totalMemoryBytes,
    appleSilicon,
    nvidia,
    amdGpu,
  };
}

export function probeHardwareEffect(
  probe: HardwareProbeFns = defaultHardwareProbeFns()
): Effect.Effect<LocalHardware, Error> {
  return Effect.tryPromise({
    try: () => probeHardwareImpl(probe),
    catch: asError,
  });
}

/** Promise façade — prefer {@link probeHardwareEffect}. */
export async function probeHardware(
  probe: HardwareProbeFns = defaultHardwareProbeFns()
): Promise<LocalHardware> {
  return Effect.runPromise(probeHardwareEffect(probe));
}

/** Effect service for an injectable local hardware probe. */
export class LocalHardwareService extends Context.Service<
  LocalHardwareService,
  {
    readonly probe: Effect.Effect<LocalHardware, Error>;
  }
>()("clawql/LocalHardwareService") {}

export function localHardwareLiveLayer(
  probe: HardwareProbeFns = defaultHardwareProbeFns()
): Layer.Layer<LocalHardwareService> {
  return Layer.succeed(LocalHardwareService, {
    probe: probeHardwareEffect(probe),
  });
}

export function localHardwareFixtureLayer(
  hardware: LocalHardware
): Layer.Layer<LocalHardwareService> {
  return Layer.succeed(LocalHardwareService, {
    probe: Effect.succeed(hardware),
  });
}
