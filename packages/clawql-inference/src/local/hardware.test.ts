import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  GIB,
  isBlackwellOrNewerNvidia,
  isH100ClassGpu,
  localHardwareFixtureLayer,
  LocalHardwareService,
  meetsGlimmerMemoryFloor,
  parseAmdFromText,
  parseComputeCapability,
  parseNvidiaSmiCsv,
  probeHardware,
  probeHardwareEffect,
  type HardwareProbeFns,
} from "./hardware.js";
import {
  blackwellGpu,
  h100Gpu,
  laptop16Gb,
  macBook32Gb,
  nvidia24GbPreBlackwell,
} from "./hardware.fixtures.js";

function fakeProbe(
  partial: Partial<HardwareProbeFns> & {
    commands?: Record<string, { ok: boolean; stdout: string }>;
  }
): HardwareProbeFns {
  const commands = partial.commands ?? {};
  return {
    osPlatform: partial.osPlatform ?? (() => "linux"),
    osArch: partial.osArch ?? (() => "x64"),
    totalMemoryBytes: partial.totalMemoryBytes ?? (() => 16 * GIB),
    runCommand:
      partial.runCommand ??
      (async (file) => {
        const hit = commands[file];
        if (!hit) return { ok: false, stdout: "", stderr: "not found" };
        return { ok: hit.ok, stdout: hit.stdout, stderr: "" };
      }),
  };
}

describe("hardware probe parsers", () => {
  it("parses nvidia-smi csv with compute capability", () => {
    const gpu = parseNvidiaSmiCsv("NVIDIA GeForce RTX 4090, 24564, 8.9\n");
    expect(gpu.present).toBe(true);
    expect(gpu.name).toContain("4090");
    expect(gpu.computeCapability).toBe(8.9);
    expect(gpu.memoryBytes).toBeGreaterThan(23 * GIB);
  });

  it("parses compute capability strings", () => {
    expect(parseComputeCapability("12.0")).toBe(12);
    expect(parseComputeCapability("9.0")).toBe(9);
    expect(parseComputeCapability("")).toBeNull();
  });

  it("detects AMD from lspci text", () => {
    const amd = parseAmdFromText(
      "03:00.0 VGA compatible controller: Advanced Micro Devices, Inc. [AMD/ATI] Navi 31"
    );
    expect(amd.present).toBe(true);
  });
});

describe("hardware probe fixtures", () => {
  it("reads a 32GB Apple Silicon MacBook without GPU tools", async () => {
    const hw = await probeHardware(
      fakeProbe({
        osPlatform: () => "darwin",
        osArch: () => "arm64",
        totalMemoryBytes: () => 32 * GIB,
      })
    );
    expect(hw).toMatchObject({
      os: "darwin",
      arch: "arm64",
      appleSilicon: true,
      totalMemoryBytes: 32 * GIB,
    });
    expect(hw.nvidia.present).toBe(false);
    expect(meetsGlimmerMemoryFloor(hw)).toBe(true);
  });

  it("reads a 16GB laptop and stays usable when GPU tools are missing", async () => {
    const hw = await probeHardware(fakeProbe({}));
    expect(hw.os).toBe("linux");
    expect(hw.totalMemoryBytes).toBe(16 * GIB);
    expect(hw.appleSilicon).toBe(false);
    expect(hw.nvidia.present).toBe(false);
    expect(meetsGlimmerMemoryFloor(hw)).toBe(false);
  });

  it("reads a 24GB NVIDIA pre-Blackwell GPU from nvidia-smi", async () => {
    const hw = await probeHardware(
      fakeProbe({
        totalMemoryBytes: () => 64 * GIB,
        commands: {
          "nvidia-smi": { ok: true, stdout: "NVIDIA GeForce RTX 4090, 24564, 8.9\n" },
        },
      })
    );
    expect(hw.nvidia.present).toBe(true);
    expect(hw.nvidia.computeCapability).toBe(8.9);
    expect(isBlackwellOrNewerNvidia(hw)).toBe(false);
    expect(meetsGlimmerMemoryFloor(hw)).toBe(true);
  });

  it("reads a Blackwell GPU compute capability 12.x", async () => {
    const hw = await probeHardware(
      fakeProbe({
        totalMemoryBytes: () => 64 * GIB,
        commands: {
          "nvidia-smi": { ok: true, stdout: "NVIDIA GeForce RTX 5090, 32607, 12.0\n" },
        },
      })
    );
    expect(isBlackwellOrNewerNvidia(hw)).toBe(true);
    expect(isH100ClassGpu(hw)).toBe(false);
  });

  it("reads an H100-class GPU", async () => {
    const hw = await probeHardware(
      fakeProbe({
        totalMemoryBytes: () => 256 * GIB,
        commands: {
          "nvidia-smi": { ok: true, stdout: "NVIDIA H100 80GB HBM3, 81559, 9.0\n" },
        },
      })
    );
    expect(isH100ClassGpu(hw)).toBe(true);
    expect(isBlackwellOrNewerNvidia(hw)).toBe(false);
  });

  it("live probe works offline without GPU tools", async () => {
    const hw = await Effect.runPromise(probeHardwareEffect());
    expect(hw.os.length).toBeGreaterThan(0);
    expect(hw.arch.length).toBeGreaterThan(0);
    expect(hw.totalMemoryBytes).toBeGreaterThan(0);
  });

  it("fixture layer injects hardware for Effect callers", async () => {
    const hw = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* LocalHardwareService;
        return yield* svc.probe;
      }).pipe(Effect.provide(localHardwareFixtureLayer(macBook32Gb)))
    );
    expect(hw.appleSilicon).toBe(true);
    expect(hw.totalMemoryBytes).toBe(32 * GIB);
  });
});

describe("exported hardware class fixtures", () => {
  it("classifies the named fixtures", () => {
    expect(macBook32Gb.appleSilicon).toBe(true);
    expect(laptop16Gb.totalMemoryBytes).toBe(16 * GIB);
    expect(nvidia24GbPreBlackwell.nvidia.memoryBytes).toBe(24 * GIB);
    expect(blackwellGpu.nvidia.computeCapability).toBe(12);
    expect(h100Gpu.nvidia.name).toMatch(/H100/);
  });
});
