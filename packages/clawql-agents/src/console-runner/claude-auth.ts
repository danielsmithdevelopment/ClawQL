/**
 * Claude credential saved in the runner's own folder.
 * The runner never reads the user's Claude login files or the Mac Keychain.
 * The saved value is never printed.
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { runnerHome } from "./customer-workspace.js";
import { writeFileAtomic } from "./runner-files.js";

export const CLAUDE_AUTH_COMMAND = "ontologiql runner claude-auth";

/** Repo checkout Mac check: `ontologiql` is not on PATH until a global install. */
export const CLAUDE_AUTH_CHECKOUT_COMMAND = "node bin/clawql.mjs runner claude-auth";

/** Documented Claude Code credential names. Confirmed in current Claude docs. */
export const CLAUDE_CODE_OAUTH_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
export const ANTHROPIC_API_KEY = "ANTHROPIC_API_KEY";

export type ClaudeAuthKind = typeof CLAUDE_CODE_OAUTH_TOKEN | typeof ANTHROPIC_API_KEY;

export type ClaudeAuthRecord = {
  readonly kind: ClaudeAuthKind;
  readonly value: string;
};

export function claudeAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(runnerHome(env), "runner", "claude-auth.json");
}

export function isClaudeAuthKind(value: string): value is ClaudeAuthKind {
  return value === CLAUDE_CODE_OAUTH_TOKEN || value === ANTHROPIC_API_KEY;
}

export function writeClaudeAuth(
  record: ClaudeAuthRecord,
  env: NodeJS.ProcessEnv = process.env
): void {
  const value = record.value.trim();
  if (!isClaudeAuthKind(record.kind) || !value) {
    throw new Error("Claude credential was empty.");
  }
  writeFileAtomic(
    claudeAuthPath(env),
    `${JSON.stringify({ kind: record.kind, value }, null, 2)}\n`,
    0o600
  );
}

export function readClaudeAuth(env: NodeJS.ProcessEnv = process.env): ClaudeAuthRecord | null {
  const path = claudeAuthPath(env);
  if (!existsSync(path)) return null;
  try {
    const mode = statSync(path).mode & 0o777;
    if (mode !== 0o600) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ClaudeAuthRecord>;
    if (!parsed.kind || !isClaudeAuthKind(parsed.kind)) return null;
    const value = typeof parsed.value === "string" ? parsed.value.trim() : "";
    if (!value) return null;
    return { kind: parsed.kind, value };
  } catch {
    return null;
  }
}

export function clearClaudeAuth(env: NodeJS.ProcessEnv = process.env): void {
  const path = join(runnerHome(env), "runner", "claude-auth.json");
  if (existsSync(path)) rmSync(path);
}

/** Pass the saved credential only in Claude's process environment. */
export function claudeAuthEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const saved = readClaudeAuth(env);
  if (!saved) return {};
  return { [saved.kind]: saved.value };
}

export function claudeMacUnavailableReason(_env: NodeJS.ProcessEnv = process.env): string {
  return (
    "Claude Code cannot read the Mac Keychain login. The runner keeps the Keychain blocked, " +
    "including ~/Library/Keychains and the Keychain Mach services. " +
    `Run \`${CLAUDE_AUTH_COMMAND}\` and paste CLAUDE_CODE_OAUTH_TOKEN from \`claude setup-token\`, ` +
    "or ANTHROPIC_API_KEY."
  );
}
