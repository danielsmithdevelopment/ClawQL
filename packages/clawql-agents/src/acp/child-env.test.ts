import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildNpmCacheDir,
  filterAcpChildEnv,
  filterBuildChildEnv,
  prepareBuildChildEnv,
} from "./child-env.js";

describe("filterAcpChildEnv (audit 5.05)", () => {
  it("strips gateway secrets, cloud credentials, and host model keys", () => {
    const filtered = filterAcpChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/agent",
      CLAWQL_HOME: "/data/clawql",
      CLAWQL_OBSERVABILITY_API_KEY: "obs-secret",
      CLAWQL_NATS_TOKEN: "nats-secret",
      AWS_SECRET_ACCESS_KEY: "aws",
      OPENAI_API_KEY: "sk-host",
      ANTHROPIC_API_KEY: "sk-anth",
      CODEX_API_KEY: "codex-host",
      GEMINI_API_KEY: "gemini-host",
      GOOGLE_API_KEY: "google-host",
      XAI_API_KEY: "xai-host",
      CURSOR_API_KEY: "cursor-host",
      CLAUDE_API_KEY: "claude-host",
      OPENAI_BASE_URL: "http://127.0.0.1:11434/v1",
      RANDOM_API_KEY: "drop-me",
      STRIPE_SECRET_KEY: "sk_live",
      GITHUB_TOKEN: "ghp_should_not_leak",
      CLAWQL_ENABLE_MEMORY: "1",
      CLAWQL_OBSIDIAN_VAULT_PATH: "/data/vault",
      CLAWQL_AGENT_CHAT_CONSOLE_URL: "http://127.0.0.1:13040",
      CLAWQL_ADAPTER_ALLOW_UNAUTHENTICATED: "1",
      PI_CODING_AGENT_DIR: "/tmp/pi-agent",
    });
    expect(filtered.PATH).toBe("/usr/bin");
    expect(filtered.CLAWQL_HOME).toBe("/data/clawql");
    expect(filtered.OPENAI_BASE_URL).toBe("http://127.0.0.1:11434/v1");
    expect(filtered.PI_CODING_AGENT_DIR).toBe("/tmp/pi-agent");
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.ANTHROPIC_API_KEY).toBeUndefined();
    expect(filtered.CODEX_API_KEY).toBeUndefined();
    expect(filtered.GEMINI_API_KEY).toBeUndefined();
    expect(filtered.GOOGLE_API_KEY).toBeUndefined();
    expect(filtered.XAI_API_KEY).toBeUndefined();
    expect(filtered.CURSOR_API_KEY).toBeUndefined();
    expect(filtered.CLAUDE_API_KEY).toBeUndefined();
    expect(filtered.CLAWQL_ENABLE_MEMORY).toBe("1");
    expect(filtered.CLAWQL_OBSIDIAN_VAULT_PATH).toBeUndefined();
    expect(filtered.CLAWQL_AGENT_CHAT_CONSOLE_URL).toBeUndefined();
    expect(filtered.CLAWQL_ADAPTER_ALLOW_UNAUTHENTICATED).toBeUndefined();
    expect(filtered.CLAWQL_OBSERVABILITY_API_KEY).toBeUndefined();
    expect(filtered.CLAWQL_NATS_TOKEN).toBeUndefined();
    expect(filtered.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(filtered.RANDOM_API_KEY).toBeUndefined();
    expect(filtered.STRIPE_SECRET_KEY).toBeUndefined();
    expect(filtered.GITHUB_TOKEN).toBeUndefined();
  });

  it("injects model keys only via explicit extras", () => {
    const filtered = filterAcpChildEnv(
      {
        PATH: "/bin",
        OPENAI_API_KEY: "sk-host-must-not-leak",
      },
      {
        OPENAI_API_KEY: "sk-from-vault",
        CODEX_API_KEY: "codex-from-vault",
        CUSTOM_FLAG: "1",
      }
    );
    expect(filtered.PATH).toBe("/bin");
    expect(filtered.OPENAI_API_KEY).toBe("sk-from-vault");
    expect(filtered.CODEX_API_KEY).toBe("codex-from-vault");
    expect(filtered.CUSTOM_FLAG).toBe("1");
  });

  it("keeps GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE, and GIT_CONFIG_*", () => {
    const filtered = filterAcpChildEnv({
      PATH: "/bin",
      GIT_DIR: "/repo/.git/worktrees/acs",
      GIT_COMMON_DIR: "/repo/.git",
      GIT_WORK_TREE: "/work",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "commit.gpgsign",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "core.hooksPath",
      OPENAI_API_KEY: "sk-host",
    });
    expect(filtered.GIT_DIR).toBe("/repo/.git/worktrees/acs");
    expect(filtered.GIT_COMMON_DIR).toBe("/repo/.git");
    expect(filtered.GIT_WORK_TREE).toBe("/work");
    expect(filtered.GIT_CONFIG_COUNT).toBe("1");
    expect(filtered.GIT_CONFIG_KEY_0).toBe("commit.gpgsign");
    expect(filtered.GIT_CONFIG_VALUE_0).toBe("false");
    expect(filtered.GIT_CONFIG_KEY_1).toBe("core.hooksPath");
    expect(filtered.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("filterBuildChildEnv", () => {
  it("keeps build variables and drops runner credentials", () => {
    const filtered = filterBuildChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/builder",
      XDG_CONFIG_HOME: "/home/builder/.config",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      CLAWQL_SYNC_ACCESS_KEY_ID: "sync-id",
      CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-token",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      GITHUB_TOKEN: "gh",
    });
    expect(filtered).toEqual({
      PATH: "/usr/bin",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    });
    expect(filtered.HOME).toBeUndefined();
    expect(filtered.XDG_CONFIG_HOME).toBeUndefined();
  });

  it("points HOME at a scratch directory so a planted npm token stays unreadable there", async () => {
    const runnerHome = await mkdtemp(join(tmpdir(), "clawql-runner-home-"));
    await writeFile(join(runnerHome, ".npmrc"), "//registry.example/:_authToken=planted-token\n");
    const scratch = await mkdtemp(join(tmpdir(), "clawql-scratch-home-"));
    const cache = await mkdtemp(join(tmpdir(), "clawql-npm-cache-"));
    const env = await prepareBuildChildEnv({
      source: { PATH: "/usr/bin", HOME: runnerHome, XDG_CONFIG_HOME: join(runnerHome, ".config") },
      scratchHome: scratch,
      cacheDir: cache,
    });
    expect(env.HOME).toBe(scratch);
    expect(env.XDG_CONFIG_HOME).toBe(join(scratch, ".config"));
    expect(env.npm_config_cache).toBe(cache);
    const scratchNpmrc = await readFile(join(scratch, ".npmrc"), "utf8");
    expect(scratchNpmrc).not.toContain("planted-token");
    const runnerNpmrc = await readFile(join(runnerHome, ".npmrc"), "utf8");
    expect(runnerNpmrc).toContain("planted-token");
  });

  it("gives each org its own npm cache and rejects an org id that is not a path segment", () => {
    const source = { TMPDIR: "/tmp" };
    const first = buildNpmCacheDir("org_alpha", source);
    const second = buildNpmCacheDir("org_beta", source);
    expect(first).toBe("/tmp/clawql-build-npm-cache/org_alpha");
    expect(second).toBe("/tmp/clawql-build-npm-cache/org_beta");
    expect(first).not.toBe(second);
    expect(() => buildNpmCacheDir("../org_beta", source)).toThrow(/single path segment/);
    expect(() => buildNpmCacheDir("org/beta", source)).toThrow(/single path segment/);
    expect(() => buildNpmCacheDir("", source)).toThrow(/single path segment/);
  });
});
