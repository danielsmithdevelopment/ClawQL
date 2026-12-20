/**
 * Resolve opaque Agent Chat model-secret refs on the runner.
 * Values stay in the ACP child environment and are never returned on the wire.
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { resolveRunnerSessionWorkspace } from "./workspace.js";

const MODEL_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_API_KEY",
  "CURSOR_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
]);

const VAULT_PROPERTY_BY_ENV: Record<string, string> = {
  OPENAI_API_KEY: "openaiApiKey",
  ANTHROPIC_API_KEY: "anthropicApiKey",
  CLAUDE_API_KEY: "claudeApiKey",
  CURSOR_API_KEY: "cursorApiKey",
  CODEX_API_KEY: "codexApiKey",
  GEMINI_API_KEY: "geminiApiKey",
  GOOGLE_API_KEY: "googleApiKey",
  XAI_API_KEY: "xaiApiKey",
};

export type RunnerModelSecretRef = {
  readonly envKey: string;
  readonly ref: string;
};

function orgHomeFromWorkspace(workspace: string): string {
  // workspace is `<orgHome>/Dashboard/agent-workspaces/<sessionId>`
  return dirname(dirname(dirname(workspace)));
}

async function readVaultProperty(orgHome: string, property: string): Promise<string | null> {
  try {
    const raw = await readFile(join(orgHome, "vault", "providers.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const value = (parsed as Record<string, unknown>)[property];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

/** Resolve session.start refs into ACP child env extras. Unknown refs are ignored. */
export async function resolveRunnerModelSecretEnv(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly refs: readonly RunnerModelSecretRef[];
  readonly env?: NodeJS.ProcessEnv;
}): Promise<NodeJS.ProcessEnv> {
  const env = input.env ?? process.env;
  const workspace = resolveRunnerSessionWorkspace({
    orgId: input.orgId,
    sessionId: input.sessionId,
    env,
  });
  const orgHome = orgHomeFromWorkspace(workspace);
  const extras: NodeJS.ProcessEnv = {};
  for (const row of input.refs) {
    const envKey = row.envKey.trim();
    const ref = row.ref.trim();
    if (!MODEL_ENV_KEYS.has(envKey) || !ref) continue;
    if (ref === `clawql:host-env:${envKey}`) {
      const value = env[envKey]?.trim();
      if (value) extras[envKey] = value;
      continue;
    }
    const prefix = `clawql:org-vault:${encodeURIComponent(input.orgId)}:`;
    if (!ref.startsWith(prefix)) continue;
    const property = ref.slice(prefix.length);
    if (property !== VAULT_PROPERTY_BY_ENV[envKey]) continue;
    const value = await readVaultProperty(orgHome, property);
    if (value) extras[envKey] = value;
  }
  return extras;
}
