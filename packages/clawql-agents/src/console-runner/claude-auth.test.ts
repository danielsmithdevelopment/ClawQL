import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ANTHROPIC_API_KEY,
  CLAUDE_AUTH_CHECKOUT_COMMAND,
  CLAUDE_AUTH_COMMAND,
  CLAUDE_CODE_OAUTH_TOKEN,
  claudeAuthEnv,
  claudeAuthPath,
  claudeMacUnavailableReason,
  readClaudeAuth,
  writeClaudeAuth,
} from "./claude-auth.js";

describe("claude auth file", () => {
  it("names checkout and global install save commands", () => {
    expect(CLAUDE_AUTH_COMMAND).toBe("ontologiql runner claude-auth");
    expect(CLAUDE_AUTH_CHECKOUT_COMMAND).toBe("node bin/clawql.mjs runner claude-auth");
  });

  it("saves one documented credential with mode 0600 and does not keep a loose file", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-claude-auth-"));
    const env = { CLAWQL_HOME: root };
    writeClaudeAuth({ kind: CLAUDE_CODE_OAUTH_TOKEN, value: "oauth-secret" }, env);
    expect(statSync(claudeAuthPath(env)).mode & 0o777).toBe(0o600);
    expect(readClaudeAuth(env)).toEqual({ kind: CLAUDE_CODE_OAUTH_TOKEN, value: "oauth-secret" });
    expect(claudeAuthEnv(env)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret" });
    expect(claudeAuthEnv(env).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("passes only the saved kind to Claude", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-claude-auth-"));
    const env = { CLAWQL_HOME: root };
    writeClaudeAuth({ kind: ANTHROPIC_API_KEY, value: "api-secret" }, env);
    expect(claudeAuthEnv(env)).toEqual({ ANTHROPIC_API_KEY: "api-secret" });
    expect(claudeAuthEnv(env).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("names the save command when no credential is stored", () => {
    const root = mkdtempSync(join(tmpdir(), "clawql-claude-auth-"));
    expect(readClaudeAuth({ CLAWQL_HOME: root })).toBeNull();
    expect(claudeMacUnavailableReason({ CLAWQL_HOME: root })).toContain(CLAUDE_AUTH_COMMAND);
    expect(claudeMacUnavailableReason({ CLAWQL_HOME: root })).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(claudeMacUnavailableReason({ CLAWQL_HOME: root })).toContain("ANTHROPIC_API_KEY");
    expect(claudeMacUnavailableReason({ CLAWQL_HOME: root })).toContain("claude setup-token");
  });
});
