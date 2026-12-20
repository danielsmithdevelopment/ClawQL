import { describe, expect, it } from "vitest";
import { laptop16Gb, macBook32Gb } from "./hardware.fixtures.js";
import { DEFAULT_PUBLIC_APP_ORIGIN, runLocalSetup } from "./local-setup.js";
import { QWEN4_MODEL_ID } from "./catalog.js";

async function dryRunText(
  hardware: typeof laptop16Gb,
  env: NodeJS.ProcessEnv = {}
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runLocalSetup({
    dryRun: true,
    hardware,
    env,
    commandExists: () => false,
    log: (line) => lines.push(line),
    spawnKeepAwake: false,
  });
  return { code, text: lines.join("\n") };
}

describe("clawql inference local-setup --dry-run", () => {
  it("prints the 16GB laptop plan without installing or mentioning Mistral", async () => {
    const { code, text } = await dryRunText(laptop16Gb);
    expect(code).toBe(0);
    expect(text).toContain(QWEN4_MODEL_ID);
    expect(text).toContain("Q4_K_M");
    expect(text).toContain("127.0.0.1");
    expect(text).toContain(DEFAULT_PUBLIC_APP_ORIGIN);
    expect(text).toMatch(/systemd-inhibit/);
    expect(text).not.toMatch(/Mistral/i);
    expect(text).not.toContain("*");
  });

  it("prints Apple Silicon sleep guidance and MLX checkpoint on a 32GB MacBook", async () => {
    const { code, text } = await dryRunText(macBook32Gb);
    expect(code).toBe(0);
    expect(text).toContain(QWEN4_MODEL_ID);
    expect(text).toContain("mlx-4bit");
    expect(text).toContain("127.0.0.1");
    expect(text).toContain("caffeinate -dims");
    expect(text).toContain(DEFAULT_PUBLIC_APP_ORIGIN);
  });

  it("uses CLAWQL_PUBLIC_APP_ORIGIN when set", async () => {
    const { text } = await dryRunText(laptop16Gb, {
      CLAWQL_PUBLIC_APP_ORIGIN: "https://app.example.test",
    });
    expect(text).toContain("https://app.example.test");
    expect(text).not.toContain(DEFAULT_PUBLIC_APP_ORIGIN);
  });
});
