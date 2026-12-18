import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveAgentChatModelSecretsEffect } from "./agent-chat-model-secrets";

describe("resolveAgentChatModelSecretsEffect (org vault file)", () => {
  let home: string;
  const prevHome = process.env.CLAWQL_HOME;
  const prevMt = process.env.CLAWQL_MANAGED_MULTI_TENANT;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-agent-chat-secrets-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.CLAWQL_HOME;
    else process.env.CLAWQL_HOME = prevHome;
    if (prevMt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    else process.env.CLAWQL_MANAGED_MULTI_TENANT = prevMt;
    await rm(home, { recursive: true, force: true });
  });

  it("loads openaiApiKey from org providers.json ahead of host env", async () => {
    const orgId = "org_live_secrets";
    const vaultDir = join(home, "orgs", orgId, "vault");
    await mkdir(vaultDir, { recursive: true });
    await writeFile(
      join(vaultDir, "providers.json"),
      `${JSON.stringify({ openaiApiKey: "sk-from-org-vault" }, null, 2)}\n`,
      "utf8"
    );

    const resolved = await Effect.runPromise(
      resolveAgentChatModelSecretsEffect({
        orgId,
        providerId: "codex",
        env: {
          ...process.env,
          CLAWQL_HOME: home,
          CLAWQL_MANAGED_MULTI_TENANT: "1",
          OPENAI_API_KEY: "sk-from-host",
        },
      })
    );

    expect(resolved.credentialSource).toBe("org_vault");
    expect(resolved.localFallbackEnv.OPENAI_API_KEY).toBe("sk-from-org-vault");
    expect(JSON.stringify(resolved.modelSecretRefs)).not.toContain("sk-from");
    expect(resolved.modelSecretRefs.some((r) => r.ref.includes("openaiApiKey"))).toBe(true);
  });
});
