/**
 * Audit 5.05 / 2.13: ACP child processes must not inherit gateway secrets.
 * Same policy as OpenBench harness (`buildHarnessChildEnv`).
 *
 * Model API keys are never copied from the host allowlist — callers must pass
 * them explicitly via `extras` (e.g. org-vault / localFallbackEnv). That keeps
 * `requireOrgVault` structural instead of relying on three co-located refuse sites.
 */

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
]);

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
    if (ACP_ENV_ALLOWLIST.has(k) || k.startsWith("LC_")) {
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
 */
const BUILD_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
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
    if (BUILD_ENV_ALLOWLIST.has(key) || key.startsWith("LC_") || key.startsWith("XDG_")) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}
