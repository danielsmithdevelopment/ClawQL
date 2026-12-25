import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const childProcessCalls = vi.hoisted(() => [] as string[]);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const track = <T extends (...args: never[]) => unknown>(name: string, fn: T): T =>
    ((...args: never[]) => {
      childProcessCalls.push(name);
      return fn(...args);
    }) as T;
  return {
    ...actual,
    spawn: track("spawn", actual.spawn),
    exec: track("exec", actual.exec),
    execFile: track("execFile", actual.execFile),
    spawnSync: track("spawnSync", actual.spawnSync),
    execSync: track("execSync", actual.execSync),
    execFileSync: track("execFileSync", actual.execFileSync),
  };
});

import {
  consumeLocalInferenceMeshEffect,
  detectLocalInferenceHardwareEffect,
} from "./local-inference";
import { probeConsoleHostHardwareEffect } from "./local-inference-hardware";
import { consumeMeshAuthKeyEffect } from "./local-inference-mesh";
import { HostedExecutionBlockedError } from "./hosted-execution-guard";

function hostedEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "1",
    CLAWQL_CONSOLE_SURFACE: "managed",
  };
}

describe("hosted local-inference never runs Tailscale or probes hardware", () => {
  beforeEach(() => {
    childProcessCalls.length = 0;
  });

  it("hosted mesh setup never calls spawn, exec, or execFile", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-hosted-mesh-"));
    const env = hostedEnv(home);
    const refused = await Effect.runPromiseExit(
      consumeLocalInferenceMeshEffect({
        orgId: "org_hosted_mesh",
        authKey: "tskey-auth-k-hosted-must-refuse",
        controlPlane: "tailscale",
        certTier: "own-domain",
        hostHeader: "127.0.0.1:3040",
        env,
      })
    );
    expect(refused._tag).toBe("Failure");
    const saved = await Effect.runPromise(
      consumeLocalInferenceMeshEffect({
        orgId: "org_hosted_mesh",
        authKey: "",
        controlPlane: "tailscale",
        certTier: "own-domain",
        hostHeader: "127.0.0.1:3040",
        env,
      })
    );
    expect(saved.meshDetail).toMatch(/tailscale up/);
    expect(childProcessCalls).toEqual([]);
  });

  it("hosted hardware probe refuses before any process starts", async () => {
    const env = hostedEnv(mkdtempSync(join(tmpdir(), "clawql-hosted-hw-")));
    await expect(Effect.runPromise(probeConsoleHostHardwareEffect(env))).rejects.toBeInstanceOf(
      HostedExecutionBlockedError
    );
    await expect(
      Effect.runPromise(
        consumeMeshAuthKeyEffect({
          authKey: "tskey-auth-k-hosted-must-refuse",
          controlPlane: "tailscale",
          consoleHostIsLocal: true,
          env,
        })
      )
    ).rejects.toBeInstanceOf(HostedExecutionBlockedError);
    expect(childProcessCalls).toEqual([]);
  });

  it("hosted detect uses the browser report and does not probe the server", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-hosted-detect-"));
    const env = hostedEnv(home);
    const stored = await Effect.runPromise(
      detectLocalInferenceHardwareEffect({
        orgId: "org_hosted_detect",
        hostHeader: "127.0.0.1:3040",
        browserReport: {
          memoryBytes: 8 * 1024 * 1024 * 1024,
          cpuCount: 4,
          platform: "linux",
          gpuModel: null,
          webgpu: false,
        },
        env,
      })
    );
    expect(stored.detect?.source).toBe("browser-reported");
    expect(childProcessCalls).toEqual([]);
  });
});
