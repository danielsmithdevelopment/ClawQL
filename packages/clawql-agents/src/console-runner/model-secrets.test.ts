import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveRunnerModelSecretEnv } from "./model-secrets.js";

describe("runner model secret refs", () => {
  it("loads an org vault key and ignores a ref for another org", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-runner-secrets-"));
    const vault = join(home, "orgs", "org-a", "vault");
    await mkdir(vault, { recursive: true });
    await writeFile(
      join(vault, "providers.json"),
      `${JSON.stringify({ anthropicApiKey: "vault-claude-key" })}\n`,
      "utf8"
    );
    const env = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      ANTHROPIC_API_KEY: "host-claude-key",
    };
    const resolved = await resolveRunnerModelSecretEnv({
      orgId: "org-a",
      sessionId: "acs_secret",
      env,
      refs: [
        {
          envKey: "ANTHROPIC_API_KEY",
          ref: "clawql:org-vault:org-a:anthropicApiKey",
        },
        {
          envKey: "ANTHROPIC_API_KEY",
          ref: "clawql:org-vault:org-b:anthropicApiKey",
        },
      ],
    });
    expect(resolved.ANTHROPIC_API_KEY).toBe("vault-claude-key");
  });
});
