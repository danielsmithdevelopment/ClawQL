import { GIB, type LocalHardware } from "./hardware.js";

export const macBook32Gb: LocalHardware = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 32 * GIB,
  appleSilicon: true,
  nvidia: { present: false, name: null, computeCapability: null, memoryBytes: null },
  amdGpu: { present: false, name: null, memoryBytes: null },
};

export const laptop16Gb: LocalHardware = {
  os: "linux",
  arch: "x64",
  totalMemoryBytes: 16 * GIB,
  appleSilicon: false,
  nvidia: { present: false, name: null, computeCapability: null, memoryBytes: null },
  amdGpu: { present: false, name: null, memoryBytes: null },
};

export const nvidia24GbPreBlackwell: LocalHardware = {
  os: "linux",
  arch: "x64",
  totalMemoryBytes: 64 * GIB,
  appleSilicon: false,
  nvidia: {
    present: true,
    name: "NVIDIA GeForce RTX 4090",
    computeCapability: 8.9,
    memoryBytes: 24 * GIB,
  },
  amdGpu: { present: false, name: null, memoryBytes: null },
};

export const blackwellGpu: LocalHardware = {
  os: "linux",
  arch: "x64",
  totalMemoryBytes: 64 * GIB,
  appleSilicon: false,
  nvidia: {
    present: true,
    name: "NVIDIA GeForce RTX 5090",
    computeCapability: 12.0,
    memoryBytes: 32 * GIB,
  },
  amdGpu: { present: false, name: null, memoryBytes: null },
};

export const h100Gpu: LocalHardware = {
  os: "linux",
  arch: "x64",
  totalMemoryBytes: 256 * GIB,
  appleSilicon: false,
  nvidia: {
    present: true,
    name: "NVIDIA H100 80GB HBM3",
    computeCapability: 9.0,
    memoryBytes: 80 * GIB,
  },
  amdGpu: { present: false, name: null, memoryBytes: null },
};
