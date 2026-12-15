import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encryptConnectionSecret } from "clawql-auth";
import { afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";

import {
  applyConnectionRegistryToBundledProviders,
  applyConnectionSecretsToEnv,
  materializeConnectionVaultData,
} from "./apply-connection-secrets.js";

describe("apply-connection-secrets", () => {
  let home: string | undefined;
  const key = "c".repeat(64);

  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it("materializes org API keys and seeds CLAWQL_BUNDLED_PROVIDERS", () => {
    home = mkdtempSync(join(tmpdir(), "clawql-apply-conn-"));
    mkdirSync(join(home, "Connections"), { recursive: true });
    mkdirSync(join(home, "vault"), { recursive: true });
    const accountId = "acc_test01";
    const secret = "ghp_gateway_materialize_ABCD";
    writeFileSync(
      join(home, "Connections", "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: accountId,
            connectionId: "github",
            providerId: "github",
            ownership: "org",
            status: "connected",
            authMethod: "api_key",
            vaultProperty: "githubToken",
            lastFour: "ABCD",
          },
        ],
      }),
    );
    writeFileSync(
      join(home, "vault", "connection-secrets.json"),
      JSON.stringify({
        version: 1,
        secrets: {
          [accountId]: encryptConnectionSecret(secret, {
            CLAWQL_CONNECTION_SECRETS_KEY: key,
            NODE_ENV: "test",
          }),
        },
      }),
    );
    writeFileSync(
      join(home, "Connections", "registry.json"),
      JSON.stringify({ version: 1, providers: ["github", "linear"] }),
    );

    const env: NodeJS.ProcessEnv = {
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      NODE_ENV: "test",
    };
    const vault = materializeConnectionVaultData(home, env);
    expect(vault.githubToken).toBe(secret);

    applyConnectionRegistryToBundledProviders(home, env);
    expect(env.CLAWQL_BUNDLED_PROVIDERS).toBe("github,linear");

    const applied = applyConnectionSecretsToEnv(home, env);
    expect(applied).toContain("CLAWQL_GITHUB_TOKEN");
    expect(env.CLAWQL_GITHUB_TOKEN).toBe(secret);
  });
});
