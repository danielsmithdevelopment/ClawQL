/**
 * Coding-agent ids, the AI provider each one sends text to, and how to start it.
 * Turn tokens read the provider table. The runner reads the launch table.
 *
 * `unknown` means the code does not name a single AI company. Do not invent one.
 *
 * npx is allowed only with an exact version. Versions below were the published
 * releases on 2026-12-25. A missing binary and a missing npx mark the agent
 * unavailable with "Install it first".
 */
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";

import { claudeMacUnavailableReason, readClaudeAuth } from "./claude-auth.js";

export const CONSOLE_RUNNER_AGENT_IDS = [
  "claude",
  "codex",
  "cursor",
  "opencode",
  "pi",
  "grok",
  "antigravity",
  "gemini",
  "kiro",
  "copilot",
  "goose",
  "cline",
  "qwen",
  "muse",
  "fx",
  "droid",
  "hermes",
  "openclaw",
] as const;

export type ConsoleRunnerAgentId = (typeof CONSOLE_RUNNER_AGENT_IDS)[number];

/** Provider recorded on a turn token. `local` only when Ontologiql started the agent on the local model. */
export type ConsoleRunnerAiProvider =
  "anthropic" | "openai" | "google" | "xai" | "cursor" | "opencode" | "pi" | "local" | "unknown";

/**
 * Provider for each agent id that exists today.
 * Claude Code is anthropic. Codex is openai. Cursor can use several companies, so its entry is `cursor`.
 * Pi and OpenCode accept more than one company key, so each keeps its own id.
 * Gemini and Antigravity are wired to Google keys. Grok is wired to the xAI key.
 */
export const CONSOLE_RUNNER_AGENT_AI_PROVIDER: Readonly<
  Record<ConsoleRunnerAgentId, Exclude<ConsoleRunnerAiProvider, "local">>
> = {
  claude: "anthropic",
  codex: "openai",
  cursor: "cursor",
  opencode: "opencode",
  pi: "pi",
  grok: "xai",
  antigravity: "google",
  gemini: "google",
  kiro: "unknown",
  copilot: "unknown",
  goose: "unknown",
  cline: "unknown",
  qwen: "unknown",
  muse: "unknown",
  fx: "unknown",
  droid: "unknown",
  hermes: "unknown",
  openclaw: "unknown",
};

export function isConsoleRunnerAgentId(value: string): value is ConsoleRunnerAgentId {
  return (CONSOLE_RUNNER_AGENT_IDS as readonly string[]).includes(value);
}

/** Session journals store the display label, for example "Claude Code". */
export const CONSOLE_RUNNER_AGENT_LABEL_TO_ID: Readonly<Record<string, ConsoleRunnerAgentId>> = {
  "claude code": "claude",
  claude: "claude",
  codex: "codex",
  cursor: "cursor",
  opencode: "opencode",
  pi: "pi",
  "grok build": "grok",
  grok: "grok",
  antigravity: "antigravity",
  "gemini cli": "gemini",
  gemini: "gemini",
  kiro: "kiro",
  "copilot cli": "copilot",
  copilot: "copilot",
  goose: "goose",
  cline: "cline",
  "qwen code": "qwen",
  qwen: "qwen",
  "muse code": "muse",
  muse: "muse",
  fx: "fx",
  droid: "droid",
  hermes: "hermes",
  openclaw: "openclaw",
};

export function consoleRunnerAgentIdFromStored(
  value: string | null | undefined
): ConsoleRunnerAgentId | null {
  const raw = value?.trim().toLowerCase() ?? "";
  if (!raw) return null;
  if (isConsoleRunnerAgentId(raw)) return raw;
  return CONSOLE_RUNNER_AGENT_LABEL_TO_ID[raw] ?? null;
}

export function aiProviderForConsoleAgent(input: {
  readonly agentId: string | null | undefined;
  readonly localModel?: boolean;
}): ConsoleRunnerAiProvider {
  if (input.localModel) return "local";
  const id = consoleRunnerAgentIdFromStored(input.agentId);
  if (!id) return "unknown";
  return CONSOLE_RUNNER_AGENT_AI_PROVIDER[id];
}

/** Providers an admin may record on an API key, plus `local`. */
export const KNOWN_API_KEY_AI_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "xai",
  "cursor",
  "opencode",
  "pi",
  "local",
] as const;

/**
 * Agent state folders the sandbox may write. Paths are relative to the home folder.
 * Each added folder is named in that agent's own docs.
 */
export const CONSOLE_RUNNER_AGENT_STATE_DIRS: Readonly<
  Record<ConsoleRunnerAgentId, readonly string[]>
> = {
  // https://code.claude.com/docs/en/authentication and settings
  claude: [".claude"],
  // https://developers.openai.com/codex/auth
  codex: [".codex"],
  // Cursor CLI keeps config under ~/.cursor
  cursor: [".cursor"],
  // https://opencode.ai/docs/config/ and https://opencode.ai/docs/troubleshooting/
  opencode: [".config/opencode", ".local/share/opencode", ".local/state/opencode"],
  // https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/configuration.md
  pi: [".pi"],
  // https://docs.grok.com/build/settings
  grok: [".grok"],
  // https://antigravity.google/docs/cli/using/ and https://antigravity.google/docs/install/
  antigravity: [".gemini/antigravity-cli", ".gemini/config"],
  // https://geminicli.com/docs/get-started/authentication/
  gemini: [".gemini"],
  // https://kiro.dev/docs/configuration/
  kiro: [".kiro"],
  // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
  copilot: [".copilot"],
  // https://goose-docs.ai/docs/guides/config-files/ and logs
  goose: [
    ".config/goose",
    ".local/share/goose",
    ".local/state/goose",
    "Library/Application Support/Goose",
  ],
  // https://docs.cline.bot/getting-started/config
  cline: [".cline"],
  // https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/
  qwen: [".qwen"],
  // https://dev.meta.ai/docs/muse-code/configuration and host operations
  muse: [".config/muse", ".local/share/muse"],
  // https://fx.sh/docs/configure-fx/configuration
  fx: [".fx"],
  // https://docs.factory.com/droid-cli/settings
  droid: [".factory"],
  // https://hermesagent.com/docs/user-guide/configuration
  hermes: [".hermes"],
  // https://docs.openclaw.ai/help/faq/where-things-live-on-disk
  openclaw: [".openclaw"],
};

/** Home files the sandbox may write for one agent. Paths are relative to the home folder. */
export const CONSOLE_RUNNER_AGENT_STATE_FILES: Readonly<
  Record<ConsoleRunnerAgentId, readonly string[]>
> = {
  // https://code.claude.com/docs/en/settings — Claude writes ~/.claude.json
  claude: [".claude.json"],
  codex: [],
  cursor: [],
  opencode: [],
  pi: [],
  grok: [],
  antigravity: [],
  gemini: [],
  kiro: [],
  copilot: [],
  goose: [],
  cline: [],
  qwen: [],
  muse: [],
  fx: [],
  droid: [],
  hermes: [],
  openclaw: [],
};

/**
 * Mac login that lives in the Keychain, with no documented file store the
 * runner can open without unblocking the Keychain.
 */
export const CONSOLE_RUNNER_MAC_KEYCHAIN_LOGIN: Readonly<
  Partial<Record<ConsoleRunnerAgentId, string>>
> = {
  antigravity:
    "Antigravity CLI stores the Mac login in the Keychain. The runner keeps the Keychain blocked, so Antigravity cannot log in on this Mac.",
};

/**
 * Inner OS sandbox for each agent. When our sandbox is on, apply only a
 * documented option that turns the inner sandbox off. If the agent starts its
 * own sandbox and has no documented option, it stays unavailable.
 */
export type ConsoleRunnerInnerSandbox = {
  readonly startsOwnSandbox: boolean;
  readonly disableArgs?: readonly string[];
  readonly disableEnv?: Readonly<Record<string, string>>;
  readonly acpMode?: string;
};

export const CONSOLE_RUNNER_INNER_SANDBOX: Readonly<
  Record<ConsoleRunnerAgentId, ConsoleRunnerInnerSandbox>
> = {
  // Claude Code's sandbox is off by default. The ACP adapter has no documented
  // flag that turns it off, so the runner does not invent one.
  claude: { startsOwnSandbox: false },
  codex: {
    startsOwnSandbox: true,
    disableEnv: {
      CODEX_ACP_EXTERNAL_SANDBOX: "true",
      INITIAL_AGENT_MODE: "external-sandbox",
    },
    acpMode: "external-sandbox",
  },
  cursor: { startsOwnSandbox: false, disableArgs: ["--sandbox", "disabled"] },
  opencode: { startsOwnSandbox: false },
  pi: { startsOwnSandbox: false },
  grok: { startsOwnSandbox: false },
  antigravity: { startsOwnSandbox: false },
  gemini: { startsOwnSandbox: false, disableEnv: { GEMINI_SANDBOX: "false" } },
  kiro: { startsOwnSandbox: false },
  copilot: { startsOwnSandbox: false, disableArgs: ["--no-sandbox"] },
  goose: {
    startsOwnSandbox: false,
    // https://goose-docs.ai/docs/guides/environment-variables/ — file secrets, Keychain stays blocked
    disableEnv: { GOOSE_DISABLE_KEYRING: "1" },
  },
  cline: { startsOwnSandbox: false },
  qwen: { startsOwnSandbox: false, disableEnv: { QWEN_SANDBOX: "false" } },
  muse: { startsOwnSandbox: false },
  fx: {
    startsOwnSandbox: false,
    // https://fx.sh/docs/configure-fx/configuration — Vercel and Google credentials fall back to ~/.fx files
    disableEnv: { FX_DISABLE_KEYCHAIN: "1" },
  },
  droid: { startsOwnSandbox: false },
  hermes: { startsOwnSandbox: false },
  openclaw: { startsOwnSandbox: false },
};

export function otherConsoleRunnerAgentStateDirs(agentId: string | null): string[] {
  const current = agentId && isConsoleRunnerAgentId(agentId) ? agentId : null;
  const dirs = new Set<string>();
  for (const id of CONSOLE_RUNNER_AGENT_IDS) {
    if (id === current) continue;
    for (const dir of CONSOLE_RUNNER_AGENT_STATE_DIRS[id]) dirs.add(dir);
  }
  return [...dirs];
}

export function otherConsoleRunnerAgentStateFiles(agentId: string | null): string[] {
  const current = agentId && isConsoleRunnerAgentId(agentId) ? agentId : null;
  const files = new Set<string>();
  for (const id of CONSOLE_RUNNER_AGENT_IDS) {
    if (id === current) continue;
    for (const file of CONSOLE_RUNNER_AGENT_STATE_FILES[id]) files.add(file);
  }
  return [...files];
}

export function macSandboxUnavailableReason(
  codingAgent: string | null,
  ourSandboxOn: boolean,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  if (!ourSandboxOn || !codingAgent || !isConsoleRunnerAgentId(codingAgent)) return null;
  if (codingAgent === "claude") {
    return readClaudeAuth(env) ? null : claudeMacUnavailableReason(env);
  }
  return CONSOLE_RUNNER_MAC_KEYCHAIN_LOGIN[codingAgent] ?? null;
}

export function innerSandboxUnavailableReason(
  codingAgent: string | null,
  ourSandboxOn: boolean,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const keychain = macSandboxUnavailableReason(codingAgent, ourSandboxOn, env);
  if (keychain) return keychain;
  if (!ourSandboxOn || !codingAgent || !isConsoleRunnerAgentId(codingAgent)) return null;
  const policy = CONSOLE_RUNNER_INNER_SANDBOX[codingAgent];
  if (!policy.startsOwnSandbox) return null;
  const hasDisable =
    (policy.disableArgs && policy.disableArgs.length > 0) ||
    (policy.disableEnv && Object.keys(policy.disableEnv).length > 0);
  if (hasDisable) return null;
  return "This agent starts its own sandbox, and it has no documented option to turn that inner sandbox off.";
}

export function applyInnerSandboxLaunch(
  codingAgent: string | null,
  launch: ConsoleRunnerResolvedLaunch,
  ourSandboxOn: boolean,
  env: NodeJS.ProcessEnv = process.env
): ConsoleRunnerResolvedLaunch | null {
  if (innerSandboxUnavailableReason(codingAgent, ourSandboxOn, env)) return null;
  if (!ourSandboxOn || !codingAgent || !isConsoleRunnerAgentId(codingAgent)) return launch;
  const policy = CONSOLE_RUNNER_INNER_SANDBOX[codingAgent];
  return {
    command: launch.command,
    args: [...(policy.disableArgs ?? []), ...(launch.args ?? [])],
    env: { ...launch.env, ...policy.disableEnv },
  };
}

export function isKnownApiKeyAiProvider(value: string): boolean {
  return (KNOWN_API_KEY_AI_PROVIDERS as readonly string[]).includes(value.trim().toLowerCase());
}

export type ConsoleRunnerAgentLaunchRow = {
  readonly id: ConsoleRunnerAgentId;
  readonly label: string;
  readonly binaries: readonly string[];
  readonly args: readonly string[];
  /** Exact npm package and version, or null when the agent must already be installed. */
  readonly npx: { readonly pkg: string; readonly version: string } | null;
};

export const CONSOLE_RUNNER_AGENT_LAUNCH: readonly ConsoleRunnerAgentLaunchRow[] = [
  {
    id: "claude",
    label: "Claude Code",
    binaries: ["claude-agent-acp"],
    args: [],
    npx: { pkg: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" },
  },
  {
    id: "codex",
    label: "Codex",
    binaries: ["codex-acp"],
    args: [],
    npx: { pkg: "@agentclientprotocol/codex-acp", version: "2.18.0" },
  },
  {
    id: "cursor",
    label: "Cursor",
    binaries: ["agent", "cursor-agent"],
    args: ["acp"],
    npx: null,
  },
  {
    id: "opencode",
    label: "OpenCode",
    binaries: ["opencode"],
    args: ["acp"],
    npx: null,
  },
  {
    id: "pi",
    label: "Pi",
    binaries: ["pi-acp"],
    args: [],
    npx: { pkg: "pi-acp", version: "0.0.36" },
  },
  {
    id: "grok",
    label: "Grok Build",
    binaries: ["grok"],
    args: ["agent", "stdio"],
    npx: { pkg: "@xai-official/grok", version: "1.0.116" },
  },
  {
    id: "antigravity",
    label: "Antigravity",
    binaries: ["agy"],
    args: ["acp"],
    npx: null,
  },
  { id: "gemini", label: "Gemini CLI", binaries: ["gemini"], args: ["--acp"], npx: null },
  { id: "kiro", label: "Kiro", binaries: ["kiro-cli"], args: ["acp"], npx: null },
  { id: "copilot", label: "Copilot CLI", binaries: ["copilot"], args: ["--acp"], npx: null },
  { id: "goose", label: "Goose", binaries: ["goose"], args: ["acp"], npx: null },
  { id: "cline", label: "Cline", binaries: ["cline"], args: ["--acp"], npx: null },
  { id: "qwen", label: "Qwen Code", binaries: ["qwen"], args: ["--acp"], npx: null },
  { id: "muse", label: "Muse Code", binaries: ["muse"], args: ["acp"], npx: null },
  { id: "fx", label: "FX", binaries: ["fx"], args: ["acp"], npx: null },
  {
    id: "droid",
    label: "Droid",
    binaries: ["droid"],
    args: ["exec", "--output-format", "acp"],
    npx: null,
  },
  {
    id: "hermes",
    label: "Hermes",
    binaries: ["hermes-acp", "hermes"],
    args: ["acp"],
    npx: null,
  },
  { id: "openclaw", label: "OpenClaw", binaries: ["openclaw"], args: ["acp"], npx: null },
];

export type ConsoleRunnerResolvedLaunch = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
};

async function findExecutable(
  names: readonly string[],
  env: NodeJS.ProcessEnv
): Promise<string | null> {
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Missing binaries are expected.
      }
    }
  }
  return null;
}

function truthy(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function hatchRegistryPath(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv
): string | null {
  const home = env.CLAWQL_HOME?.trim() || join(process.cwd(), ".clawql");
  const multi =
    truthy(env.CLAWQL_MANAGED_MULTI_TENANT) || Boolean(env.CLAWQL_MANAGED_ORG_ID?.trim());
  if (multi) {
    const safe = (orgId ?? "").trim();
    if (!safe || safe.includes("..") || safe.includes("/") || safe.includes("\\")) return null;
    return join(home, "orgs", safe, "Dashboard", "acp-agents.json");
  }
  return join(home, "Dashboard", "acp-agents.json");
}

async function resolveRegisteredLaunch(
  codingAgent: string,
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv
): Promise<ConsoleRunnerResolvedLaunch | null> {
  if (!/^acp_[a-f0-9]{12}$/.test(codingAgent)) return null;
  const path = hatchRegistryPath(orgId, env);
  if (!path) return null;
  let parsed: { version?: unknown; agents?: unknown };
  try {
    parsed = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; agents?: unknown };
  } catch {
    return null;
  }
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.agents)) return null;
  const row = parsed.agents.find(
    (agent) => agent && typeof agent === "object" && (agent as { id?: unknown }).id === codingAgent
  ) as { argv?: unknown } | undefined;
  if (!row || !Array.isArray(row.argv) || row.argv.length === 0) return null;
  const binary = typeof row.argv[0] === "string" ? row.argv[0] : "";
  if (!binary || binary.includes("/") || binary.includes("\\")) return null;
  const resolved = await findExecutable([binary], env);
  if (!resolved) return null;
  const args = row.argv.slice(1).filter((part): part is string => typeof part === "string");
  return { command: resolved, args };
}

/**
 * Start a coding agent that is already installed, or with an exact npx version.
 * Never downloads "whatever is newest".
 */
export async function resolveConsoleRunnerLaunch(
  codingAgent: string | null,
  orgId?: string | null,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConsoleRunnerResolvedLaunch | null> {
  const row = codingAgent
    ? CONSOLE_RUNNER_AGENT_LAUNCH.find((item) => item.id === codingAgent)
    : undefined;
  if (row && codingAgent) {
    if (codingAgent === "pi" && !(await findExecutable(["pi"], env))) return null;
    if (codingAgent === "hermes") {
      const hermesAcp = await findExecutable(["hermes-acp"], env);
      if (hermesAcp) return { command: hermesAcp, args: [] };
      const hermes = await findExecutable(["hermes"], env);
      if (hermes) return { command: hermes, args: ["acp"] };
      return null;
    }
    const resolved = await findExecutable(row.binaries, env);
    if (resolved) return { command: resolved, args: row.args };
    if (!row.npx) return null;
    const npx = await findExecutable(["npx"], env);
    if (!npx) return null;
    const pinned = `${row.npx.pkg}@${row.npx.version}`;
    const args = codingAgent === "grok" ? ["-y", pinned, "agent", "stdio"] : ["-y", pinned];
    return { command: npx, args };
  }
  if (!codingAgent) return null;
  return resolveRegisteredLaunch(codingAgent, orgId, env);
}

export async function listConsoleRunnerAgentAvailability(
  env: NodeJS.ProcessEnv = process.env,
  ourSandboxOn = process.platform === "darwin" && env.CLAWQL_RUNNER_NO_SANDBOX !== "1"
): Promise<{ id: string; label: string; available: boolean; reason: string | null }[]> {
  const rows = [];
  for (const row of CONSOLE_RUNNER_AGENT_LAUNCH) {
    const launch = await resolveConsoleRunnerLaunch(row.id, null, env);
    const inner = innerSandboxUnavailableReason(row.id, ourSandboxOn, env);
    rows.push({
      id: row.id,
      label: row.label,
      available: Boolean(launch) && !inner,
      reason: inner ?? (launch ? null : "Install it first"),
    });
  }
  return rows;
}
