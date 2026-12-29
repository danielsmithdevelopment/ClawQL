import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  encryptConnectionSecret,
  mergedAuthHeadersEffect,
  setConnectionSecretsEnvLookup,
} from "clawql-auth";
import { runWithMcpRequestContext } from "clawql-core";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readState, seedState } from "../../scripts/testing/postgres-state/state-store.mjs";

const mergedAuthHeaders = (specLabel?: string): Record<string, string> =>
  Effect.runSync(mergedAuthHeadersEffect(specLabel));

import {
  applyConnectionRegistryToBundledProviders,
  applyConnectionSecretsToEnv,
  materializeConnectionVaultData,
} from "./apply-connection-secrets.js";
import {
  bumpConnectionSecretsGenerationAsync,
  invalidateOrgConnectionSecretsCache,
  prefetchOrgConnectionSecrets,
  registerOrgConnectionSecretsEnvLookup,
  resolveOrgConnectionProviderEnv,
} from "./org-connection-secrets.js";

describe("apply-connection-secrets / org resolver", () => {
  let home: string | undefined;
  const key = "c".repeat(64);

  beforeEach(() => {
    invalidateOrgConnectionSecretsCache();
    setConnectionSecretsEnvLookup(undefined);
  });

  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = undefined;
    invalidateOrgConnectionSecretsCache();
    setConnectionSecretsEnvLookup(undefined);
    delete process.env.CLAWQL_HOME;
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_CONNECTION_SECRETS_KEY;
    delete process.env.CLAWQL_GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  async function writeOrgGithubSecret(
    root: string,
    orgId: string,
    accountId: string,
    secret: string
  ) {
    const orgHome = join(root, "orgs", orgId);
    mkdirSync(join(orgHome, "Connections"), { recursive: true });
    mkdirSync(join(orgHome, "vault"), { recursive: true });
    await seedState(
      join(orgHome, "Connections", "accounts.json"),
      {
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
            lastFour: secret.slice(-4),
          },
        ],
      },
      { CLAWQL_HOME: home }
    );
    writeFileSync(
      join(orgHome, "vault", "connection-secrets.json"),
      JSON.stringify({
        version: 1,
        secrets: {
          [accountId]: encryptConnectionSecret(
            secret,
            {
              CLAWQL_CONNECTION_SECRETS_KEY: key,
              NODE_ENV: "test",
            },
            { orgId, accountId }
          ),
        },
      })
    );
    await seedState(
      join(orgHome, "Connections", "registry.json"),
      { version: 1, providers: ["github"] },
      { CLAWQL_HOME: home }
    );
  }

  it("materializes org API keys without writing process.env at boot", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-apply-conn-"));
    const orgId = "org_mat";
    const accountId = "acc_test01";
    const secret = "ghp_gateway_materialize_ABCD";
    await writeOrgGithubSecret(home, orgId, accountId, secret);

    const env: NodeJS.ProcessEnv = {
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      NODE_ENV: "test",
    };
    const orgHome = join(home, "orgs", orgId);
    const accounts = await readState(join(orgHome, "Connections", "accounts.json"), env);
    const vault = materializeConnectionVaultData(orgHome, env, orgId, accounts);
    expect(vault.githubToken).toBe(secret);

    applyConnectionRegistryToBundledProviders(home, env);
    // Multi-tenant: do not seed global bundled providers from a single org.
    expect(env.CLAWQL_BUNDLED_PROVIDERS).toBeUndefined();

    expect(applyConnectionSecretsToEnv(orgHome, env)).toEqual([]);
    expect(env.CLAWQL_GITHUB_TOKEN).toBeUndefined();
  });

  it("resolves secrets per org and isolates Org A from Org B", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-org-iso-"));
    const secretA = "ghp_org_a_secret_AAAA";
    const secretB = "ghp_org_b_secret_BBBB";
    await writeOrgGithubSecret(home, "org_a", "acc_a", secretA);
    await writeOrgGithubSecret(home, "org_b", "acc_b", secretB);

    const env: NodeJS.ProcessEnv = {
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      NODE_ENV: "test",
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = key;

    await prefetchOrgConnectionSecrets("org_a", env, { rootHome: home });
    await prefetchOrgConnectionSecrets("org_b", env, { rootHome: home });
    const envA = resolveOrgConnectionProviderEnv("org_a", env, { rootHome: home });
    const envB = resolveOrgConnectionProviderEnv("org_b", env, { rootHome: home });
    expect(envA.CLAWQL_GITHUB_TOKEN).toBe(secretA);
    expect(envB.CLAWQL_GITHUB_TOKEN).toBe(secretB);
    expect(envA.CLAWQL_GITHUB_TOKEN).not.toBe(envB.CLAWQL_GITHUB_TOKEN);

    registerOrgConnectionSecretsEnvLookup();
    const headersA = runWithMcpRequestContext({ tenantId: "org_a", sessionId: "s1" }, () =>
      mergedAuthHeaders("github")
    );
    const headersB = runWithMcpRequestContext({ tenantId: "org_b", sessionId: "s2" }, () =>
      mergedAuthHeaders("github")
    );
    expect(headersA.Authorization).toBe(`Bearer ${secretA}`);
    expect(headersB.Authorization).toBe(`Bearer ${secretB}`);
  });

  it("multi-tenant never falls back to gateway process.env (VLT-04 / cross-tenant)", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-no-env-fb-"));
    // Org C has no GitHub connection. Gateway process.env has a token (e.g. ClawQL's own).
    const env: NodeJS.ProcessEnv = {
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      NODE_ENV: "test",
    };
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONNECTION_SECRETS_KEY = key;
    process.env.GITHUB_TOKEN = "ghp_gateway_operator_should_not_leak";
    process.env.CLAWQL_GITHUB_TOKEN = "ghp_gateway_operator_should_not_leak";
    process.env.GH_TOKEN = "ghp_gateway_operator_should_not_leak";

    mkdirSync(join(home, "orgs", "org_c", "Connections"), { recursive: true });
    await seedState(
      join(home, "orgs", "org_c", "Connections", "registry.json"),
      { version: 1, providers: [] },
      { CLAWQL_HOME: home }
    );

    await prefetchOrgConnectionSecrets("org_c", env, { rootHome: home });
    registerOrgConnectionSecretsEnvLookup();
    const headers = runWithMcpRequestContext({ tenantId: "org_c", sessionId: "s-c" }, () =>
      mergedAuthHeaders("github")
    );
    expect(headers.Authorization).toBeUndefined();
    expect(
      resolveOrgConnectionProviderEnv("org_c", env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBeUndefined();
  });

  it("stops serving a secret immediately after generation bump (remove)", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-gen-bump-"));
    const orgId = "org_rm";
    const accountId = "acc_rm";
    const secret = "ghp_remove_me_now_ZZZZ";
    await writeOrgGithubSecret(home, orgId, accountId, secret);
    const env: NodeJS.ProcessEnv = {
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      NODE_ENV: "test",
    };
    await prefetchOrgConnectionSecrets(orgId, env, { rootHome: home });
    expect(
      resolveOrgConnectionProviderEnv(orgId, env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBe(secret);

    // Simulate remove: delete ciphertext + bump generation.
    const orgHome = join(home, "orgs", orgId);
    writeFileSync(
      join(orgHome, "vault", "connection-secrets.json"),
      JSON.stringify({ version: 1, secrets: {} })
    );
    writeFileSync(join(orgHome, "vault", "connection-secrets.generation"), "2\n");
    await bumpConnectionSecretsGenerationAsync(orgHome, env);
    await seedState(
      join(orgHome, "Connections", "accounts.json"),
      { version: 1, accounts: [] },
      { CLAWQL_HOME: home }
    );

    await prefetchOrgConnectionSecrets(orgId, env, { rootHome: home });
    expect(
      resolveOrgConnectionProviderEnv(orgId, env, { rootHome: home }).CLAWQL_GITHUB_TOKEN
    ).toBeUndefined();
  });
});
