import { describe, expect, it } from "vitest";

import {
  PREVIEW_SANDBOX_REFUSED_MESSAGE,
  PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS,
  PreviewSandboxInvariantError,
  assertPreviewBrowserSandboxInvariant,
  buildPreviewBrowserSeatbeltProfile,
  resolvePreviewBrowserSandboxPlan,
} from "./preview-sandbox.js";
import { parseLsofListenOutput } from "./port-discovery.js";

describe("T42d preview browser sandbox policy and invariant", () => {
  it("builds a macOS Seatbelt profile that denies customer browser profiles, secrets, and non-loopback network", () => {
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir: "/Users/alice/.ClawQL/runner/preview-profiles/clawql-hosted-browser-abc",
      homeDir: "/Users/alice",
    });
    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(
      '(subpath "/Users/alice/.ClawQL/runner/preview-profiles/clawql-hosted-browser-abc")'
    );
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(allow network-bind (local ip "localhost:*"))');
    expect(profile).toContain('(allow network-inbound (local ip "localhost:*"))');
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
    for (const rel of PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS) {
      expect(profile).toContain(`(deny file-read* (subpath "/Users/alice/${rel}"))`);
      expect(profile).toContain(`(deny file-write* (subpath "/Users/alice/${rel}"))`);
    }
  });

  it("restricts Seatbelt outbound TCP strictly to allowed loopback ports when provided", () => {
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir: "/tmp/preview-profile",
      homeDir: "/Users/alice",
      allowedLoopbackPorts: [3000, 4173, 3000, -1, 99999],
    });
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:3000"))');
    expect(profile).toContain('(allow network-outbound (remote tcp "127.0.0.1:3000"))');
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:4173"))');
    expect(profile).toContain('(allow network-outbound (remote tcp "127.0.0.1:4173"))');
    expect(profile).not.toContain('(allow network-outbound (remote ip "localhost:*"))');
  });

  it("uses non-nested outer Seatbelt with loopback-only network on macOS when sandbox-exec is available", () => {
    const plan = resolvePreviewBrowserSandboxPlan({
      profileDir: "/tmp/preview-profile",
      homeDir: "/Users/alice",
      platform: "darwin",
      sandboxExecAvailable: true,
    });
    expect(plan.allowed).toBe(true);
    expect(plan.mode).toBe("outer_seatbelt_loopback_only");
    expect(plan.outerSandboxOn).toBe(true);
    expect(plan.browserSandboxOn).toBe(false);
    expect(plan.networkRestrictedToLoopback).toBe(true);
    expect(plan.seatbeltProfile).toContain("(deny network*)");
    expect(() =>
      assertPreviewBrowserSandboxInvariant({
        plan,
        chromiumArgs: ["--headless=new", "--no-sandbox"],
      })
    ).not.toThrow();
  });

  it("uses Chromium's own sandbox on Linux (never passes --no-sandbox)", () => {
    const plan = resolvePreviewBrowserSandboxPlan({
      profileDir: "/tmp/preview-profile",
      homeDir: "/home/alice",
      platform: "linux",
      sandboxExecAvailable: false,
      browserSandboxAvailable: true,
    });
    expect(plan.allowed).toBe(true);
    expect(plan.mode).toBe("browser_sandbox");
    expect(plan.outerSandboxOn).toBe(false);
    expect(plan.browserSandboxOn).toBe(true);
    expect(() =>
      assertPreviewBrowserSandboxInvariant({
        plan,
        chromiumArgs: ["--headless=new"],
      })
    ).not.toThrow();
    expect(() =>
      assertPreviewBrowserSandboxInvariant({
        plan,
        chromiumArgs: ["--headless=new", "--no-sandbox"],
      })
    ).toThrow(PreviewSandboxInvariantError);
  });

  it("refuses to launch when neither outer sandbox nor Chromium sandbox is available", () => {
    const plan = resolvePreviewBrowserSandboxPlan({
      profileDir: "/tmp/preview-profile",
      homeDir: "/home/alice",
      platform: "linux",
      sandboxExecAvailable: false,
      browserSandboxAvailable: false,
    });
    expect(plan.allowed).toBe(false);
    expect(plan.mode).toBe("refused");
    if (!plan.allowed) {
      expect(plan.reason).toBe(PREVIEW_SANDBOX_REFUSED_MESSAGE);
    }
    expect(() =>
      assertPreviewBrowserSandboxInvariant({
        plan,
        chromiumArgs: ["--headless=new"],
      })
    ).toThrow(PreviewSandboxInvariantError);
  });

  it("refuses an outer wrapper that disables Chromium's sandbox without loopback-only network restriction", () => {
    const plan = resolvePreviewBrowserSandboxPlan({
      profileDir: "/tmp/preview-profile",
      outerWrapper: {
        forbidsNestedSandbox: true,
        loopbackOnlyNetwork: false,
        wrap: (spec) => ({ command: spec.command, args: spec.args }),
      },
    });
    expect(plan.allowed).toBe(false);
    expect(plan.mode).toBe("refused");
  });

  it("parses macOS lsof TCP LISTEN rows for loopback listeners and ignores non-loopback IPs", () => {
    const sample = [
      "p1234",
      "n127.0.0.1:4173",
      "n10.0.0.15:8080",
      "p5678",
      "n[::1]:3000",
      "n*:5173",
      "n192.168.1.22:9000",
    ].join("\n");
    expect(parseLsofListenOutput(sample)).toEqual([
      { pid: 1234, address: "127.0.0.1", port: 4173 },
      { pid: 5678, address: "::1", port: 3000 },
      { pid: 5678, address: "0.0.0.0", port: 5173 },
    ]);
  });
});
