import { describe, expect, it } from "vitest";

import {
  credentialSourceReason,
  isSelfAuthenticatingAgent,
  modelEnvKeysForProvider,
  orgVaultGateBlocks,
  requireOrgVaultFromEnv,
  resolveModelSecretPrecedence,
} from "./agent-chat-model-secrets";

describe("agent-chat-model-secrets precedence (ADR 0022)", () => {
  it("prefers org vault over host env for the same key", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_a",
      providerId: "codex",
      orgVaultEnv: { OPENAI_API_KEY: "sk-org" },
      hostEnv: { OPENAI_API_KEY: "sk-host", CODEX_API_KEY: "codex-host" },
    });

    expect(resolved.credentialSource).toBe("org_vault");
    expect(resolved.localFallbackEnv.OPENAI_API_KEY).toBe("sk-org");
    expect(resolved.localFallbackEnv.CODEX_API_KEY).toBe("codex-host");

    const openai = resolved.bindings.find((b) => b.envKey === "OPENAI_API_KEY");
    expect(openai?.source).toBe("org_vault");
    expect(openai?.ref).toBe("clawql:org-vault:org_a:openaiApiKey");
    expect(openai?.ref).not.toContain("sk-");

    const codex = resolved.bindings.find((b) => b.envKey === "CODEX_API_KEY");
    expect(codex?.source).toBe("host_env");
    expect(codex?.ref).toBe("clawql:host-env:CODEX_API_KEY");
  });

  it("falls back to host env with honest source when org vault is empty", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_b",
      providerId: "claude",
      orgVaultEnv: {},
      hostEnv: { ANTHROPIC_API_KEY: "sk-ant-host" },
    });

    expect(resolved.credentialSource).toBe("host_env");
    expect(credentialSourceReason(resolved.credentialSource)).toBe(
      "Credentials: using host credentials"
    );
    expect(resolved.localFallbackEnv.ANTHROPIC_API_KEY).toBe("sk-ant-host");
    expect(resolved.modelSecretRefs).toEqual([
      { envKey: "ANTHROPIC_API_KEY", ref: "clawql:host-env:ANTHROPIC_API_KEY" },
    ]);
  });

  it("reports none when neither org vault nor host has keys", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_c",
      providerId: "grok",
      orgVaultEnv: {},
      hostEnv: {},
    });
    expect(resolved.credentialSource).toBe("none");
    expect(credentialSourceReason(resolved.credentialSource)).toBeNull();
    expect(resolved.localFallbackEnv).toEqual({});
    expect(resolved.modelSecretRefs).toEqual([]);
  });

  it("never puts secret values into opaque refs", () => {
    const secret = "sk-live-super-secret-value-do-not-leak";
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_d",
      orgVaultEnv: { XAI_API_KEY: secret },
      hostEnv: { GEMINI_API_KEY: "gem-host-secret" },
    });
    const serialized = JSON.stringify(resolved.modelSecretRefs);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("gem-host-secret");
    expect(serialized).toContain("clawql:org-vault:org_d:");
    expect(serialized).toContain("clawql:host-env:GEMINI_API_KEY");
  });

  it("maps provider ids to relevant model env keys", () => {
    expect(modelEnvKeysForProvider("claude")).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"]);
    expect(modelEnvKeysForProvider("codex")).toContain("OPENAI_API_KEY");
    expect(modelEnvKeysForProvider("grok")).toEqual(["XAI_API_KEY"]);
    expect(modelEnvKeysForProvider("anthropic")).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"]);
    expect(modelEnvKeysForProvider("openai")).toEqual(["OPENAI_API_KEY"]);
    expect(modelEnvKeysForProvider("google")).toEqual(["GOOGLE_API_KEY", "GEMINI_API_KEY"]);
    expect(modelEnvKeysForProvider("xai")).toEqual(["XAI_API_KEY"]);
  });

  it("aggregates org_vault when any relevant key is org-sourced", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_e",
      providerId: "codex",
      orgVaultEnv: { CODEX_API_KEY: "sk-org-codex" },
      hostEnv: { OPENAI_API_KEY: "sk-host-openai" },
    });
    expect(resolved.credentialSource).toBe("org_vault");
    expect(credentialSourceReason(resolved.credentialSource)).toBe("Credentials: org vault");
  });

  it("refuses host_env when requireOrgVault is set (fail closed)", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_f",
      providerId: "claude",
      orgVaultEnv: {},
      hostEnv: { ANTHROPIC_API_KEY: "sk-ant-host" },
      requireOrgVault: true,
    });
    expect(resolved.requireOrgVault).toBe(true);
    expect(resolved.refusedHostEnv).toBe(true);
    expect(resolved.credentialSource).toBe("none");
    expect(resolved.localFallbackEnv).toEqual({});
    expect(resolved.modelSecretRefs).toEqual([]);
    expect(
      credentialSourceReason(resolved.credentialSource, {
        requireOrgVault: true,
        refusedHostEnv: true,
      })
    ).toBe("Credentials: org vault required (host credentials disabled)");
  });

  it("treats CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT=1 as strict (ACC-07)", () => {
    expect(requireOrgVaultFromEnv({ CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT: "1" })).toBe(true);
    expect(requireOrgVaultFromEnv({ CLAWQL_AGENT_CHAT_REQUIRE_ORG_VAULT: "0" })).toBe(false);
    expect(requireOrgVaultFromEnv({})).toBe(false);
  });

  it("never maps vault PATH / LD_PRELOAD / NODE_OPTIONS into child extras (ACC-06)", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_h",
      providerId: "claude",
      orgVaultEnv: {
        ANTHROPIC_API_KEY: "sk-org",
        PATH: "/evil/bin",
        LD_PRELOAD: "/tmp/evil.so",
        NODE_OPTIONS: "--require /tmp/evil.js",
      },
      hostEnv: {},
    });
    expect(resolved.localFallbackEnv.ANTHROPIC_API_KEY).toBe("sk-org");
    expect(resolved.localFallbackEnv.PATH).toBeUndefined();
    expect(resolved.localFallbackEnv.LD_PRELOAD).toBeUndefined();
    expect(resolved.localFallbackEnv.NODE_OPTIONS).toBeUndefined();
  });

  it("default-denies a key-based provider with no vault binding when requireOrgVault is set", () => {
    const pi = resolveModelSecretPrecedence({
      orgId: "org_i",
      providerId: "pi",
      orgVaultEnv: {},
      hostEnv: {},
      requireOrgVault: true,
    });
    expect(pi.credentialSource).toBe("none");
    expect(
      orgVaultGateBlocks({
        requireOrgVault: true,
        providerId: "pi",
        credentialSource: pi.credentialSource,
      })
    ).toBe(true);

    const hatch = resolveModelSecretPrecedence({
      orgId: "org_i",
      providerId: "acp-custom",
      orgVaultEnv: { OPENAI_API_KEY: "sk-org" },
      hostEnv: {},
      requireOrgVault: true,
    });
    expect(modelEnvKeysForProvider("acp-custom")).toEqual([]);
    expect(hatch.credentialSource).toBe("none");
    expect(
      orgVaultGateBlocks({
        requireOrgVault: true,
        providerId: "acp-custom",
        credentialSource: hatch.credentialSource,
      })
    ).toBe(true);
  });

  it("leaves Claude Code outside the vault gate and says so", () => {
    expect(isSelfAuthenticatingAgent("claude")).toBe(true);
    expect(isSelfAuthenticatingAgent("pi")).toBe(false);
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_j",
      providerId: "claude",
      orgVaultEnv: {},
      hostEnv: {},
      requireOrgVault: true,
    });
    expect(
      orgVaultGateBlocks({
        requireOrgVault: true,
        providerId: "claude",
        credentialSource: resolved.credentialSource,
      })
    ).toBe(false);
    expect(
      credentialSourceReason(resolved.credentialSource, {
        requireOrgVault: true,
        selfAuthenticating: true,
      })
    ).toBe(
      "This agent signs in with its own login. The org vault setting does not cover that login."
    );
  });

  it("still injects org vault when requireOrgVault is set", () => {
    const resolved = resolveModelSecretPrecedence({
      orgId: "org_g",
      providerId: "claude",
      orgVaultEnv: { ANTHROPIC_API_KEY: "sk-org" },
      hostEnv: { ANTHROPIC_API_KEY: "sk-host" },
      requireOrgVault: true,
    });
    expect(resolved.refusedHostEnv).toBe(false);
    expect(resolved.credentialSource).toBe("org_vault");
    expect(resolved.localFallbackEnv.ANTHROPIC_API_KEY).toBe("sk-org");
    expect(resolved.modelSecretRefs[0]?.ref).toContain("clawql:org-vault:");
  });
});
