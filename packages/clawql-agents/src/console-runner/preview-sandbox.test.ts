import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  PREVIEW_SANDBOX_REFUSED_MESSAGE,
  PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS,
  PreviewSandboxInvariantError,
  assertPreviewBrowserSandboxInvariant,
  buildPreviewBrowserSeatbeltProfile,
  canonicalizeSeatbeltPath,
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

  it("restricts Seatbelt outbound TCP strictly to localhost:<port> with zero 127.0.0.1 rules and blocks unlisted local ports", () => {
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir: "/Users/alice/.ClawQL/runner/preview-profiles/p1",
      homeDir: "/Users/alice",
      allowedLoopbackPorts: [3000, 4173, 3000, -1, 99999],
    });
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:3000"))');
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:4173"))');
    // Unlisted local port (e.g. 4174) and wildcard outbound MUST NOT be allowed!
    expect(profile).not.toContain("localhost:4174");
    expect(profile).not.toContain("127.0.0.1");
    expect(profile).not.toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(profile).not.toContain('(allow network-outbound (remote ip "*"))');
  });

  it("canonicalizes symlinked profileDir and homeDir via realpathSync (e.g. macOS /var -> /private/var)", () => {
    const base = mkdtempSync(join(tmpdir(), "clawql-sb-realpath-"));
    try {
      const realPrivateVar = join(base, "private", "var", "folders", "abc");
      const realHome = join(base, "real-users", "alice");
      mkdirSync(realPrivateVar, { recursive: true });
      mkdirSync(realHome, { recursive: true });

      const symlinkedVar = join(base, "var");
      const symlinkedHome = join(base, "home-link");
      symlinkSync(join(base, "private", "var"), symlinkedVar);
      symlinkSync(realHome, symlinkedHome);

      // Test both an existing symlinked dir and a not-yet-created leaf inside a symlinked ancestor.
      const symlinkedProfileDir = join(symlinkedVar, "folders", "abc", "new-preview-profile");
      const expectedCanonicalProfile = join(realpathSync(realPrivateVar), "new-preview-profile");
      const expectedCanonicalHome = realpathSync(realHome);

      expect(canonicalizeSeatbeltPath(symlinkedProfileDir)).toBe(expectedCanonicalProfile);
      expect(canonicalizeSeatbeltPath(symlinkedHome)).toBe(expectedCanonicalHome);

      const profile = buildPreviewBrowserSeatbeltProfile({
        profileDir: symlinkedProfileDir,
        homeDir: symlinkedHome,
      });
      expect(profile).toContain(`(allow file-read* (subpath "${expectedCanonicalProfile}"))`);
      expect(profile).toContain(`(allow file-write* (subpath "${expectedCanonicalProfile}"))`);
      expect(profile).toContain(
        `(deny file-read* (subpath "${join(expectedCanonicalHome, ".ClawQL/runner")}"))`
      );
      expect(profile).not.toContain(symlinkedProfileDir);
      expect(profile).not.toContain(symlinkedHome);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("allows connecting strictly to localhost:<proxyPort> when proxyPort is passed to buildPreviewBrowserSeatbeltProfile", () => {
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir: "/Users/alice/.ClawQL/runner/preview-profiles/p-proxy",
      homeDir: "/Users/alice",
      proxyPort: 49123,
    });
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain('(allow network-outbound (remote tcp "localhost:49123"))');
    expect(profile).not.toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(profile).not.toContain("127.0.0.1");

    const combined = buildPreviewBrowserSeatbeltProfile({
      profileDir: "/Users/alice/.ClawQL/runner/preview-profiles/p-proxy",
      homeDir: "/Users/alice",
      allowedLoopbackPorts: [3000],
      proxyPort: 49123,
    });
    expect(combined).toContain('(allow network-outbound (remote tcp "localhost:3000"))');
    expect(combined).toContain('(allow network-outbound (remote tcp "localhost:49123"))');
    expect(combined).not.toContain('(allow network-outbound (remote ip "localhost:*"))');
  });

  it("Mac check script invokes the real shipped resolveHostedChromiumPath(), buildPreviewBrowserSeatbeltProfile(), and createPreviewLoopbackProxy()", () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const script = readFileSync(
      join(repoRoot, "scripts/ops/ontologiql-preview-mac-check.sh"),
      "utf8"
    );
    expect(script).toContain("resolveHostedChromiumPath");
    expect(script).toContain("buildPreviewBrowserSeatbeltProfile");
    expect(script).toContain("createPreviewLoopbackProxy");
    expect(script).toContain("UNLISTED_PORT");
    expect(script).toContain("PROXY_PORT");
    expect(script).toContain("1.1.1.1");
    expect(script).not.toContain("(deny file-write*)");
    expect(script).not.toContain("--no-proxy-server");
    expect(script).not.toContain('"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"');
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
