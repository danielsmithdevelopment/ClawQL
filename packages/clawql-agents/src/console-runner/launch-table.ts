/**
 * Coding-agent ids and the AI provider each one sends text to.
 * Turn tokens read this table. The launch list stays in the dashboard until T09.
 *
 * `unknown` means the code does not name a single AI company. Do not invent one.
 */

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

export function isKnownApiKeyAiProvider(value: string): boolean {
  return (KNOWN_API_KEY_AI_PROVIDERS as readonly string[]).includes(value.trim().toLowerCase());
}
