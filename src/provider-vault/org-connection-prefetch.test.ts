import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { seedState } from "../../scripts/testing/postgres-state/state-store.mjs";
import { decryptConnectionSecret, encryptConnectionSecret } from "clawql-auth";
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
    await seedState(
      join(orgHome, "Connections", "accounts.json"),
      {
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
      },
      { CLAWQL_HOME: home }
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

  it("does not resurrect an account removed while OAuth refresh is in flight while still updating surviving accounts", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-vault-refresh-race-"));
    const orgId = "org_refresh_race";
    const key = "e".repeat(64);
    const encEnv = { CLAWQL_CONNECTION_SECRETS_KEY: key };
    const expiredAt = Date.now() - 60_000;

    const cipherRemoved = encryptConnectionSecret(
      JSON.stringify({
        kind: "oauth_token",
        token: {
          accessToken: "google_old_access",
          refreshToken: "google_refresh_tok",
          expiresAtMs: expiredAt,
        },
      }),
      encEnv,
      { orgId, accountId: "acc_removed" }
    );
    const cipherKept = encryptConnectionSecret(
      JSON.stringify({
        kind: "oauth_token",
        token: {
          accessToken: "slack_old_access",
          refreshToken: "slack_refresh_tok",
          expiresAtMs: expiredAt,
        },
      }),
      encEnv,
      { orgId, accountId: "acc_kept" }
    );

    const orgHome = join(home, "orgs", orgId);
    mkdirSync(join(orgHome, "Connections"), { recursive: true });
    mkdirSync(join(orgHome, "vault"), { recursive: true });
    await seedState(
      join(orgHome, "Connections", "accounts.json"),
      {
        version: 1,
        accounts: [
          {
            id: "acc_removed",
            ownership: "org",
            status: "connected",
            authMethod: "oauth_code",
            vaultProperty: "googleAccessToken",
            providerId: "google",
          },
          {
            id: "acc_kept",
            ownership: "org",
            status: "connected",
            authMethod: "oauth_code",
            vaultProperty: "slackToken",
            providerId: "slack",
          },
        ],
      },
      { CLAWQL_HOME: home }
    );

    let vaultVersion = 1;
    let vaultSecrets: Record<string, string> = {
      acc_removed: cipherRemoved,
      acc_kept: cipherKept,
    };
    let vaultPostCount = 0;

    const vaultServer = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        res.end(
          JSON.stringify({
            data: {
              data: { version: 1, secrets: vaultSecrets },
              metadata: { version: vaultVersion },
            },
          })
        );
        return;
      }
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        vaultPostCount += 1;
        const parsed = JSON.parse(raw) as {
          options?: { cas?: number };
          data?: { secrets?: Record<string, string> };
        };
        if (parsed.options?.cas !== vaultVersion) {
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              errors: ["check-and-set parameter did not match the current version"],
            })
          );
          return;
        }
        vaultVersion += 1;
        vaultSecrets = { ...(parsed.data?.secrets ?? {}) };
        res.end(JSON.stringify({ data: { version: vaultVersion } }));
      });
    });

    const oauthServer = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (body.includes("google_refresh_tok")) {
          // Simulate another server deleting acc_removed while its OAuth refresh is in flight.
          vaultVersion += 1;
          const next = { ...vaultSecrets };
          delete next.acc_removed;
          vaultSecrets = next;
          res.end(
            JSON.stringify({ access_token: "google_new_should_not_resurrect", expires_in: 3600 })
          );
          return;
        }
        res.end(JSON.stringify({ access_token: "slack_new_refreshed_access", expires_in: 3600 }));
      });
    });

    await Promise.all([
      new Promise<void>((resolve) => vaultServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve)),
    ]);
    const vaultAddr = vaultServer.address();
    const oauthAddr = oauthServer.address();
    if (
      !vaultAddr ||
      typeof vaultAddr === "string" ||
      !oauthAddr ||
      typeof oauthAddr === "string"
    ) {
      throw new Error("mock servers did not bind");
    }
    close = async () => {
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          vaultServer.close((err) => (err ? reject(err) : resolve()))
        ),
        new Promise<void>((resolve, reject) =>
          oauthServer.close((err) => (err ? reject(err) : resolve()))
        ),
      ]);
    };

    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      VAULT_ADDR: `http://127.0.0.1:${vaultAddr.port}`,
      VAULT_TOKEN: "prefetch-token",
      CLAWQL_OAUTH_GOOGLE_TOKEN_URL: `http://127.0.0.1:${oauthAddr.port}/google/token`,
      CLAWQL_OAUTH_SLACK_TOKEN_URL: `http://127.0.0.1:${oauthAddr.port}/slack/token`,
      NODE_ENV: "test",
    };

    await prefetchOrgConnectionSecrets(orgId, env, { rootHome: home });

    expect(vaultPostCount).toBe(1);
    expect(vaultSecrets.acc_removed).toBeUndefined();
    expect(vaultSecrets.acc_kept).toBeTruthy();

    const decryptedKept = JSON.parse(
      decryptConnectionSecret(vaultSecrets.acc_kept!, env, { orgId, accountId: "acc_kept" })
    ) as { token?: { accessToken?: string } };
    expect(decryptedKept.token?.accessToken).toBe("slack_new_refreshed_access");

    const resolved = resolveOrgConnectionProviderEnv(orgId, env, { rootHome: home });
    expect(resolved.CLAWQL_GOOGLE_ACCESS_TOKEN).toBeUndefined();
    expect(resolved.CLAWQL_SLACK_TOKEN).toBe("slack_new_refreshed_access");
  });

  it("skips Vault write completely when all refreshed OAuth accounts were removed in flight", async () => {
    home = mkdtempSync(join(tmpdir(), "clawql-vault-refresh-skip-"));
    const orgId = "org_refresh_skip";
    const key = "f".repeat(64);
    const expiredAt = Date.now() - 60_000;

    const cipherOnly = encryptConnectionSecret(
      JSON.stringify({
        kind: "oauth_token",
        token: {
          accessToken: "slack_old_only",
          refreshToken: "slack_only_refresh_tok",
          expiresAtMs: expiredAt,
        },
      }),
      { CLAWQL_CONNECTION_SECRETS_KEY: key },
      { orgId, accountId: "acc_only" }
    );

    const orgHome = join(home, "orgs", orgId);
    mkdirSync(join(orgHome, "Connections"), { recursive: true });
    mkdirSync(join(orgHome, "vault"), { recursive: true });
    await seedState(
      join(orgHome, "Connections", "accounts.json"),
      {
        version: 1,
        accounts: [
          {
            id: "acc_only",
            ownership: "org",
            status: "connected",
            authMethod: "oauth_code",
            vaultProperty: "slackToken",
            providerId: "slack",
          },
        ],
      },
      { CLAWQL_HOME: home }
    );

    let vaultVersion = 1;
    let vaultSecrets: Record<string, string> = { acc_only: cipherOnly };
    let vaultPostCount = 0;

    const vaultServer = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        res.end(
          JSON.stringify({
            data: {
              data: { version: 1, secrets: vaultSecrets },
              metadata: { version: vaultVersion },
            },
          })
        );
        return;
      }
      vaultPostCount += 1;
      res.statusCode = 500;
      res.end(JSON.stringify({ errors: ["unexpected Vault POST"] }));
    });

    const oauthServer = createServer((_req, res) => {
      // Remove the sole account while its refresh is in flight.
      vaultVersion += 1;
      vaultSecrets = {};
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ access_token: "slack_new_should_not_write", expires_in: 3600 }));
    });

    await Promise.all([
      new Promise<void>((resolve) => vaultServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => oauthServer.listen(0, "127.0.0.1", resolve)),
    ]);
    const vaultAddr = vaultServer.address();
    const oauthAddr = oauthServer.address();
    if (
      !vaultAddr ||
      typeof vaultAddr === "string" ||
      !oauthAddr ||
      typeof oauthAddr === "string"
    ) {
      throw new Error("mock servers did not bind");
    }
    close = async () => {
      await Promise.all([
        new Promise<void>((resolve, reject) =>
          vaultServer.close((err) => (err ? reject(err) : resolve()))
        ),
        new Promise<void>((resolve, reject) =>
          oauthServer.close((err) => (err ? reject(err) : resolve()))
        ),
      ]);
    };

    const env: NodeJS.ProcessEnv = {
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "1",
      CLAWQL_CONNECTION_SECRETS_KEY: key,
      VAULT_ADDR: `http://127.0.0.1:${vaultAddr.port}`,
      VAULT_TOKEN: "prefetch-token",
      CLAWQL_OAUTH_SLACK_TOKEN_URL: `http://127.0.0.1:${oauthAddr.port}/slack/token`,
      NODE_ENV: "test",
    };

    await prefetchOrgConnectionSecrets(orgId, env, { rootHome: home });

    expect(vaultPostCount).toBe(0);
    expect(vaultSecrets).toEqual({});
    expect(
      resolveOrgConnectionProviderEnv(orgId, env, { rootHome: home }).CLAWQL_SLACK_TOKEN
    ).toBeUndefined();
  });
});
