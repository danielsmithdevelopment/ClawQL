import { describe, expect, it } from "vitest";
import { filterAcpChildEnv } from "./child-env.js";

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
});
