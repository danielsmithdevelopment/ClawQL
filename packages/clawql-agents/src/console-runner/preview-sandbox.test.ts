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
  it("builds a macOS Seatbelt profile with profile allow strictly AFTER ~/.ClawQL/runner denies and zero 127.0.0.1 literals", () => {
    const profileDir = "/Users/alice/.ClawQL/runner/preview-profiles/clawql-hosted-browser-abc";
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir,
      homeDir: "/Users/alice",
    });
    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(allow network-bind (local ip "localhost:*"))');
    expect(profile).toContain('(allow network-inbound (local ip "localhost:*"))');
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
    // Item 4b: macOS Seatbelt ONLY accepts "localhost" or "*", NEVER "127.0.0.1"!
    expect(profile).not.toContain("127.0.0.1");

    for (const rel of PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS) {
      expect(profile).toContain(`(deny file-read* (subpath "/Users/alice/${rel}"))`);
      expect(profile).toContain(`(deny file-write* (subpath "/Users/alice/${rel}"))`);
    }

    // Item 4a & 4c: In macOS Seatbelt, LAST matching rule wins. Profile read+write allow MUST come
    // strictly AFTER the deny rules for ~/.ClawQL/runner so Chromium can access its own profile dir!
    const denyReadRunnerIdx = profile.indexOf(
      '(deny file-read* (subpath "/Users/alice/.ClawQL/runner"))'
    );
    const denyWriteRunnerIdx = profile.indexOf(
      '(deny file-write* (subpath "/Users/alice/.ClawQL/runner"))'
    );
    const allowReadProfileIdx = profile.indexOf(`(allow file-read* (subpath "${profileDir}"))`);
    const allowWriteProfileIdx = profile.indexOf(`(allow file-write* (subpath "${profileDir}"))`);

    expect(denyReadRunnerIdx).toBeGreaterThan(-1);
    expect(denyWriteRunnerIdx).toBeGreaterThan(-1);
    expect(allowReadProfileIdx).toBeGreaterThan(denyReadRunnerIdx);
    expect(allowReadProfileIdx).toBeGreaterThan(denyWriteRunnerIdx);
    expect(allowWriteProfileIdx).toBeGreaterThan(denyReadRunnerIdx);
    expect(allowWriteProfileIdx).toBeGreaterThan(denyWriteRunnerIdx);
  });

  it("restricts Seatbelt outbound TCP strictly to localhost:<port> with zero 127.0.0.1 rules", () => {
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir: "/tmp/preview-profile",
      homeDir: "/Users/alice",
      allowedLoopbackPorts: [3000, 4173, 3000, -1, 99999],
    });
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:3000"))');
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:4173"))');
    expect(profile).not.toContain("127.0.0.1");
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
    expect(plan.seatbeltProfile).not.toContain("127.0.0.1");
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
