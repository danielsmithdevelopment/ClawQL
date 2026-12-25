/**
 * Audit 5.05 / 2.13: ACP child processes must not inherit gateway secrets.
 * Same policy as OpenBench harness (`buildHarnessChildEnv`).
 *
 * Model API keys are never copied from the host allowlist — callers must pass
 * them explicitly via `extras` (e.g. org-vault / localFallbackEnv). That keeps
 * `requireOrgVault` structural instead of relying on three co-located refuse sites.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const ACP_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "CLAWQL_HOME",
  "CLAWQL_ENABLE_MEMORY",
  "CLAWQL_BUNDLED_OFFLINE",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  // Agent CLI config dirs / non-secret base URLs only — never model keys.
  "OPENAI_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "PI_CODING_AGENT_DIR",
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_CONFIG_COUNT",
]);

function keepGitConfig(key: string): boolean {
  return /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key);
}

/**
 * Build a filtered environment for ACP agent spawns.
 * Strips ClawQL gateway credentials, cloud provider vault secrets, and
 * other `*_KEY` / `*_TOKEN` / `*_SECRET` values unless allowlisted.
 * Model keys must arrive through `extras`.
 */
export function filterAcpChildEnv(
  source: NodeJS.ProcessEnv = process.env,
  extras: NodeJS.ProcessEnv = {}
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v == null) continue;
    if (/^CLAWQL_.*(KEY|TOKEN|SECRET|PASSWORD)/i.test(k) && k !== "CLAWQL_HOME") continue;
    if (/^(AWS_|AZURE_|GCP_|GOOGLE_APPLICATION_|STRIPE_|GITHUB_TOKEN)/i.test(k)) continue;
    if (ACP_ENV_ALLOWLIST.has(k) || k.startsWith("LC_") || keepGitConfig(k)) {
      childEnv[k] = v;
    }
  }
  for (const [k, v] of Object.entries(extras)) {
    if (v != null) childEnv[k] = v;
  }
  return childEnv;
}

/**
 * Setup, check, shell, and dev-server commands run inside a repository clone.
 * They get the variables a build needs, and nothing else from the runner.
 * HOME and XDG_* are not copied: those paths are the runner's own files.
 */
const BUILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "LANG",
]);

export function filterBuildChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value == null) continue;
    if (BUILD_ENV_ALLOWLIST.has(key) || key.startsWith("LC_")) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}

function singlePathSegment(raw: string, label: string): string {
  const id = raw.trim();
  if (
    !id ||
    id === "." ||
    id.startsWith(".") ||
    id.includes("..") ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("\0")
  ) {
    throw new Error(`Build ${label} must be a single path segment.`);
  }
  return id;
}

/**
 * Point a build child at a scratch home beside the session workspace.
 * The npm cache is per org. It holds package names and registry hosts,
 * so one org's builds must not share another org's cache directory.
 */
export async function prepareBuildChildEnv(input: {
  readonly source?: NodeJS.ProcessEnv;
  readonly scratchHome: string;
  readonly cacheDir: string;
}): Promise<NodeJS.ProcessEnv> {
  const home = input.scratchHome;
  const config = join(home, ".config");
  const data = join(home, ".local", "share");
  const cache = join(home, ".cache");
  await mkdir(config, { recursive: true, mode: 0o700 });
  await mkdir(data, { recursive: true, mode: 0o700 });
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await mkdir(dirname(input.cacheDir), { recursive: true, mode: 0o700 });
  await mkdir(input.cacheDir, { recursive: true, mode: 0o700 });
  const userconfig = join(home, ".npmrc");
  await writeFile(userconfig, "", { mode: 0o600 });
  return {
    ...filterBuildChildEnv(input.source ?? process.env),
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    npm_config_cache: input.cacheDir,
    npm_config_userconfig: userconfig,
  };
}

export function buildScratchHome(workspaceRoot: string, sessionId: string): string {
  const safe = singlePathSegment(sessionId, "home");
  return join(dirname(workspaceRoot), ".clawql-build-home", safe);
}

export function buildNpmCacheDir(orgId: string, source: NodeJS.ProcessEnv = process.env): string {
  const safe = singlePathSegment(orgId, "cache");
  const tmp = source.TMPDIR?.trim() || source.TMP?.trim() || source.TEMP?.trim() || "/tmp";
  return join(tmp.replace(/\/+$/, "") || "/tmp", "clawql-build-npm-cache", safe);
}
