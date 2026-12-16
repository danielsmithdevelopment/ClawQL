import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encryptConnectionSecret } from "clawql-auth";
import {
  invalidateOrgConnectionSecretsCache,
  prefetchOrgConnectionSecrets,
  resolveOrgConnectionProviderEnv,
} from "./org-connection-secrets.js";
import { resetVaultAuthCacheForTests } from "./hashicorp-connection-secrets.js";

describe("prefetchOrgConnectionSecrets", () => {
  let home: string | undefined;
  let close: (() => Promise<void>) | undefined;

  afterEach(async () => {
    invalidateOrgConnectionSecretsCache();
    resetVaultAuthCacheForTests();
    if (close) await close();
    close = undefined;
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
  });

  it("fills the cache from Vault before the sync lookup", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-vault-prefetch-"));
    const orgId = "org_vault";
    const key = "d".repeat(64);
    const secret = "ghp_prefetched_secret";
    const cipher = encryptConnectionSecret(
      secret,
      { CLAWQL_CONNECTION_SECRETS_KEY: key },
      {
        orgId,
        accountId: "acc_vault",
      }
    );
    const orgHome = join(home, "orgs", orgId);
    mkdirSync(join(orgHome, "Connections"), { recursive: true });
    writeFileSync(
      join(orgHome, "Connections", "accounts.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acc_vault",
            ownership: "org",
            status: "connected",
            vaultProperty: "githubToken",
            providerId: "github",
          },
        ],
      })
    );

    let sawTokenHeader = false;
    const server = createServer((req, res) => {
      sawTokenHeader = req.headers["x-vault-token"] === "prefetch-token";
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { data: { secrets: { acc_vault: cipher } } } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("vault mock did not bind");
    close = () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      VAULT_ADDR: `http://127.0.0.1:${address.port}`,
      VAULT_TOKEN: "prefetch-token",
      NODE_ENV: "test",
    };

    expect(resolveOrgConnectionProviderEnv(orgId, env, { rootHome: home })).toEqual({});
    await prefetchOrgConnectionSecrets(orgId, env, { rootHome: home });
    expect(sawTokenHeader).toBe(true);
    expect(
      resolveOrgConnectionProviderEnv(orgId, env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBe(secret);
  });
});
