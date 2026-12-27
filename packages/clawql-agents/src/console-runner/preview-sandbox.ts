/**
 * Sandbox policy and invariant enforcement for the T42d preview browser.
 *
 * Non-negotiable invariant (T42d step 3 + T11 step 4):
 * - NEVER launch Chromium with NEITHER sandbox active (`outerSandboxOn || browserSandboxOn`
 *   must always hold).
 * - macOS Seatbelt does not allow nested sandboxes. When our Seatbelt outer
 *   sandbox is active on macOS, Chromium's inner sandbox is disabled ONLY
 *   because our Seatbelt sandbox is on AND strictly confines network access to
 *   loopback (`127.0.0.1` / `localhost`) on this computer.
 * - When no outer sandbox is active (e.g. Linux without an outer wrapper),
 *   Chromium MUST run with its own built-in sandbox enabled (never `--no-sandbox`).
 */
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type PreviewBrowserSandboxMode =
  "outer_seatbelt_loopback_only" | "outer_wrapper" | "browser_sandbox" | "refused";

export type PreviewBrowserCommandSpec = {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly profileDir: string;
  readonly allowedLoopbackPorts?: readonly number[];
};

/** Optional caller-supplied outer sandbox wrapper (e.g. Seatbelt / container / bwrap). */
export type PreviewBrowserSandboxWrapper = {
  /** True when the outer sandbox prevents Chromium's inner sandbox from nesting. */
  readonly forbidsNestedSandbox: boolean;
  /** True when the outer sandbox restricts network egress strictly to loopback. */
  readonly loopbackOnlyNetwork: boolean;
  readonly wrap: (spec: PreviewBrowserCommandSpec) => {
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  };
};

export type PreviewBrowserSandboxPlan =
  | {
      readonly allowed: true;
      readonly mode: Exclude<PreviewBrowserSandboxMode, "refused">;
      readonly outerSandboxOn: boolean;
      readonly browserSandboxOn: boolean;
      readonly networkRestrictedToLoopback: boolean;
      readonly seatbeltProfile: string | null;
      readonly wrapper: PreviewBrowserSandboxWrapper | null;
    }
  | {
      readonly allowed: false;
      readonly mode: "refused";
      readonly outerSandboxOn: false;
      readonly browserSandboxOn: false;
      readonly networkRestrictedToLoopback: true;
      readonly seatbeltProfile: null;
      readonly wrapper: null;
      readonly reason: string;
    };

export class PreviewSandboxInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewSandboxInvariantError";
  }
}

export const PREVIEW_SANDBOX_REFUSED_MESSAGE =
  "Preview browser cannot start because neither the OS sandbox nor Chromium's sandbox is available.";

/** Customer browser profiles and sensitive directories denied inside the macOS Seatbelt profile. */
export const PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS: readonly string[] = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".config/gcloud",
  ".config/gh",
  ".config/google-chrome",
  ".config/chromium",
  ".mozilla",
  ".ClawQL/runner",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Chromium",
  "Library/Application Support/BraveSoftware",
  "Library/Application Support/Microsoft Edge",
  "Library/Application Support/Firefox",
  "Library/Safari",
  "Library/Cookies",
  "Library/Keychains",
];

function escapeSeatbeltLiteral(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/**
 * Canonicalize a path for macOS Seatbelt `(subpath ...)` rules.
 * On macOS, `mktemp` returns `/var/folders/...` which resolves via symlink to
 * `/private/var/folders/...`; Seatbelt matches against the canonical realpath,
 * so unresolved symlink paths would fail to match. When the leaf does not exist
 * yet, resolves the deepest existing ancestor with `realpathSync` and re-joins
 * the remaining path segments.
 */
export function canonicalizeSeatbeltPath(targetPath: string): string {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;
  while (true) {
    if (existsSync(cursor)) {
      let realAncestor: string;
      try {
        realAncestor = realpathSync(cursor);
      } catch {
        realAncestor = cursor;
      }
      return trailing.length > 0 ? join(realAncestor, ...trailing.reverse()) : realAncestor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    const segment = cursor.slice(parent.endsWith("/") ? parent.length : parent.length + 1);
    if (segment) trailing.push(segment);
    cursor = parent;
  }
}

function normalizePorts(ports?: readonly number[]): readonly number[] {
  if (!ports || ports.length === 0) return [];
  const unique = new Set<number>();
  for (const raw of ports) {
    const port = Math.floor(raw);
    if (Number.isFinite(port) && port >= 1 && port <= 65535) {
      unique.add(port);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

/**
 * Build a macOS Seatbelt (SBPL) profile for the preview browser:
 * - Canonicalizes `profileDir` and `homeDir` via `realpathSync` so `/var` -> `/private/var`
 *   symlinks on macOS always match Seatbelt's kernel path checks.
 * - Denies writes everywhere except the fresh empty profile directory and temp dirs.
 * - Denies reading customer secrets and customer browser profiles (zero customer cookies).
 * - Denies ALL network access except loopback (`localhost`) on this computer.
 *
 * NOTE: macOS Seatbelt network rules are fixed at Chromium launch time and cannot be
 * hot-reloaded when a dev server starts later on a new port. Therefore, the per-preview
 * local HTTP+CONNECT loopback proxy (`createPreviewLoopbackProxy`) plus WebRTC
 * non-proxied-UDP disablement (`--webrtc-ip-handling-policy=disable_non_proxied_udp`)
 * is the primary cross-protocol control (covering HTTP, WebSocket, and WebRTC across
 * main page, subframes, popups, and Web/Service Workers), backed by the CDP Fetch
 * request filter and OS/Seatbelt sandbox as defense-in-depth layers.
 */
export function buildPreviewBrowserSeatbeltProfile(input: {
  readonly profileDir: string;
  readonly homeDir?: string;
  readonly allowedLoopbackPorts?: readonly number[];
  /** Local loopback preview proxy port to allow alongside `allowedLoopbackPorts`. */
  readonly proxyPort?: number;
}): string {
  const profileAbs = canonicalizeSeatbeltPath(input.profileDir);
  const realHome = canonicalizeSeatbeltPath(input.homeDir ?? homedir());
  const rawPorts: number[] = [];
  if (input.allowedLoopbackPorts) {
    rawPorts.push(...input.allowedLoopbackPorts);
  }
  if (input.proxyPort !== undefined) {
    rawPorts.push(input.proxyPort);
  }
  const ports = normalizePorts(rawPorts);

  const deniedReads = PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS.map((rel) => {
    const full = escapeSeatbeltLiteral(join(realHome, rel));
    return `(deny file-read* (subpath "${full}"))`;
  }).join("\n");

  const deniedWrites = PREVIEW_SEATBELT_DENIED_HOME_SUBPATHS.map((rel) => {
    const full = escapeSeatbeltLiteral(join(realHome, rel));
    return `(deny file-write* (subpath "${full}"))`;
  }).join("\n");

  const outboundRules =
    ports.length > 0
      ? ports.map((port) => `(allow network-outbound (remote tcp "localhost:${port}"))`).join("\n")
      : `(allow network-outbound (remote ip "localhost:*"))`;

  // macOS Seatbelt evaluates rules in order where the LAST matching rule wins.
  // Because `profileAbs` lives inside `~/.ClawQL/runner/preview-profiles/...`,
  // the profile allow rules MUST appear strictly AFTER all sensitive-path denies.
  return `; Ontologiql T42d preview browser Seatbelt profile (non-nested, loopback-only)
(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  (subpath "/tmp")
  (subpath "/private/tmp"))
${deniedReads}
${deniedWrites}
(allow file-read* (subpath "${escapeSeatbeltLiteral(profileAbs)}"))
(allow file-write* (subpath "${escapeSeatbeltLiteral(profileAbs)}"))
(deny network*)
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
${outboundRules}
`;
}

export function isMacOsSandboxExecAvailable(
  platform: NodeJS.Platform = process.platform,
  sandboxExecPath = "/usr/bin/sandbox-exec"
): boolean {
  if (platform !== "darwin") return false;
  try {
    accessSync(sandboxExecPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolvePreviewBrowserSandboxPlan(input: {
  readonly profileDir: string;
  readonly homeDir?: string;
  readonly allowedLoopbackPorts?: readonly number[];
  readonly proxyPort?: number;
  readonly platform?: NodeJS.Platform;
  readonly sandboxExecAvailable?: boolean;
  readonly outerWrapper?: PreviewBrowserSandboxWrapper | null;
  readonly browserSandboxAvailable?: boolean;
}): PreviewBrowserSandboxPlan {
  const platform = input.platform ?? process.platform;
  const browserSandboxAvailable = input.browserSandboxAvailable !== false;

  if (input.outerWrapper) {
    const outer = input.outerWrapper;
    if (outer.forbidsNestedSandbox && !outer.loopbackOnlyNetwork) {
      return {
        allowed: false,
        mode: "refused",
        outerSandboxOn: false,
        browserSandboxOn: false,
        networkRestrictedToLoopback: true,
        seatbeltProfile: null,
        wrapper: null,
        reason:
          "Preview browser refused: an outer sandbox that disables Chromium's sandbox must restrict network reachability to loopback.",
      };
    }
    const browserSandboxOn = !outer.forbidsNestedSandbox && browserSandboxAvailable;
    return {
      allowed: true,
      mode: "outer_wrapper",
      outerSandboxOn: true,
      browserSandboxOn,
      networkRestrictedToLoopback: true,
      seatbeltProfile: null,
      wrapper: outer,
    };
  }

  const seatbeltAvailable = input.sandboxExecAvailable ?? isMacOsSandboxExecAvailable(platform);
  if (platform === "darwin" && seatbeltAvailable) {
    // T11 step 4 + T42d step 3: macOS Seatbelt cannot nest; keep our Seatbelt ON
    // and restrict network reachability strictly to loopback on this computer.
    const profile = buildPreviewBrowserSeatbeltProfile({
      profileDir: input.profileDir,
      homeDir: input.homeDir,
      allowedLoopbackPorts: input.allowedLoopbackPorts,
      proxyPort: input.proxyPort,
    });
    return {
      allowed: true,
      mode: "outer_seatbelt_loopback_only",
      outerSandboxOn: true,
      browserSandboxOn: false,
      networkRestrictedToLoopback: true,
      seatbeltProfile: profile,
      wrapper: null,
    };
  }

  if (browserSandboxAvailable) {
    return {
      allowed: true,
      mode: "browser_sandbox",
      outerSandboxOn: false,
      browserSandboxOn: true,
      networkRestrictedToLoopback: true,
      seatbeltProfile: null,
      wrapper: null,
    };
  }

  return {
    allowed: false,
    mode: "refused",
    outerSandboxOn: false,
    browserSandboxOn: false,
    networkRestrictedToLoopback: true,
    seatbeltProfile: null,
    wrapper: null,
    reason: PREVIEW_SANDBOX_REFUSED_MESSAGE,
  };
}

/**
 * Runtime invariant assertion invoked right before spawning Chromium.
 * Guarantees we NEVER launch Chromium with neither sandbox on.
 */
export function assertPreviewBrowserSandboxInvariant(input: {
  readonly plan: PreviewBrowserSandboxPlan;
  readonly chromiumArgs: readonly string[];
}): void {
  const { plan, chromiumArgs } = input;
  if (!plan.allowed || (!plan.outerSandboxOn && !plan.browserSandboxOn)) {
    throw new PreviewSandboxInvariantError(
      plan.allowed ? PREVIEW_SANDBOX_REFUSED_MESSAGE : plan.reason
    );
  }
  const hasNoSandboxFlag = chromiumArgs.includes("--no-sandbox");
  if (hasNoSandboxFlag && !plan.outerSandboxOn) {
    throw new PreviewSandboxInvariantError(
      "Invariant violation: --no-sandbox is forbidden unless our outer sandbox is active."
    );
  }
  if (hasNoSandboxFlag && !plan.networkRestrictedToLoopback) {
    throw new PreviewSandboxInvariantError(
      "Invariant violation: disabling Chromium's inner sandbox requires loopback-only network restriction."
    );
  }
  if (!hasNoSandboxFlag && !plan.browserSandboxOn && !plan.outerSandboxOn) {
    throw new PreviewSandboxInvariantError(PREVIEW_SANDBOX_REFUSED_MESSAGE);
  }
}
