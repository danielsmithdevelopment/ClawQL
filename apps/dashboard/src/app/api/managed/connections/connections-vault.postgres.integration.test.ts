/**
 * Saved credentials from the Connections routes to a provider call, with a real
 * HashiCorp Vault, a real Postgres and the built gateway.
 *
 * The console routes run in this process. The gateway is a separate process on
 * its own disk. GitHub, Slack and the sign-in provider are local servers.
 *
 * Skips when `CLAWQL_STATE_DATABASE_URL` or the test Vault is not set.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { decryptWormEntryDetailsEffect, type WORMEntry } from "clawql-audit";
import {
  acquireStatePostgresTestLock,
  decryptConnectionSecret,
  releaseStatePostgresTestLock,
  stateDatabaseUrl,
} from "clawql-core";
import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { upsertOAuthConnectionAccountEffect } from "@/lib/managed/live/connection-accounts";
import type { ManagedSession } from "@/lib/managed/session";
import { managedRequest } from "@/test-utils/d6b-wire-harness";

import { startConsoleOrg, type ConsoleOrg } from "../../../../../test-utils/console-org";
import {
  callTool,
  GatewayBootError,
  startFakeProvider,
  startGateway,
  type FakeProvider,
  type GatewayProcess,
} from "../../../../../test-utils/gateway-harness";
import { listDiskFilesRecursive } from "../../../../../test-utils/two-server-harness";
import {
  startTestVault,
  testVaultConfigured,
  type TestVault,
} from "../../../../../test-utils/vault-harness";
import { GET as listChats, POST as sendChat } from "../agent-chat/route";
import { GET as oauthCallback } from "./oauth/callback/route";
import { DELETE, GET, POST } from "./route";

const ORG = "org_vault_connections";
const LIST_REPOS = "repos/list-for-authenticated-user";

type ConnectionsList = {
  connections: {
    id: string;
    status: string;
    accounts: { id: string; detail: string; action: string }[];
  }[];
};

describe.skipIf(!stateDatabaseUrl() || !testVaultConfigured())(
  "saved connections with a real Vault",
  () => {
    let org: ConsoleOrg;
    let vault: TestVault;
    let provider: FakeProvider;
    let gateway: GatewayProcess;
    let adminToken: string;
    let apiKey: string;
    let gatewayEnv: NodeJS.ProcessEnv;
    const consoleLogs: string[] = [];
    const originalConsoleError = console.error;

    const secretPath = `clawql/orgs/${ORG}/connection-secrets`;

    async function connect(token: string, body: Record<string, unknown>) {
      const res = await POST(managedRequest(token, { method: "POST", body: JSON.stringify(body) }));
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as Record<string, never> };
    }

    async function addGithub(secret: string): Promise<string> {
      const res = await connect(adminToken, {
        action: "add_account",
        providerId: "github",
        secret,
      });
      expect(res.status, res.text).toBe(200);
      return (res.json as unknown as { account: { id: string } }).account.id;
    }

    async function connection(id: string) {
      const res = await GET(managedRequest(adminToken, { method: "GET" }));
      const list = (await res.json()) as ConnectionsList;
      return list.connections.find((c) => c.id === id);
    }

    const listRepos = () =>
      callTool({ baseUrl: gateway.baseUrl, apiKey }, "execute", {
        operationId: LIST_REPOS,
        args: {},
      });

    /** `execute` attempts and results in the gateway's write-once audit file, decrypted. */
    async function gatewayToolAudit(): Promise<Record<string, unknown>[]> {
      const db = new DatabaseSync(join(org.gatewayHome, "worm", "clawql-worm.sqlite"), {
        readOnly: true,
      });
      let entries: WORMEntry[];
      try {
        entries = db
          .prepare("SELECT entry_json FROM worm_entries ORDER BY chain_index")
          .all()
          .map((row) => JSON.parse(String(row.entry_json)) as WORMEntry);
      } finally {
        db.close();
      }
      const calls = entries.filter((entry) => entry.type.startsWith("TOOL_CALL_"));
      return Promise.all(
        calls.map(async (entry) => ({
          type: entry.type,
          orgId: entry.metadata?.orgId,
          operationId: entry.metadata?.operationId,
          ok: entry.metadata?.ok,
          actor: (await Effect.runPromise(decryptWormEntryDetailsEffect(entry)))?.actor,
        }))
      );
    }

    async function vaultVersions(): Promise<Record<string, { destroyed: boolean }>> {
      const res = await vault.root("GET", `secret/metadata/${secretPath}`);
      expect(res.status).toBe(200);
      return (res.body as unknown as { data: { versions: Record<string, { destroyed: boolean }> } })
        .data.versions;
    }

    beforeAll(async () => {
      // This file truncates the shared tables, so the suite must run it alone.
      await acquireStatePostgresTestLock();
      vault = await startTestVault();
      provider = await startFakeProvider();
      org = await startConsoleOrg({
        orgIds: [ORG],
        sharedEnv: {
          VAULT_ADDR: vault.proxyAddr,
          VAULT_KUBERNETES_AUTH_MOUNT: vault.authMount,
        },
        consoleEnv: {
          VAULT_KUBERNETES_ROLE: "clawql-console",
          VAULT_KUBERNETES_JWT: vault.serviceAccountJwt("clawql-console"),
          CLAWQL_OPENAI_BASE_URL: provider.baseUrl,
          CLAWQL_CONSOLE_RATE_LIMIT_CONNECTIONS_PER_MIN: "500",
          CLAWQL_CONSOLE_RATE_LIMIT_CONNECTIONS_IP_PER_MIN: "500",
        },
      });
      gatewayEnv = {
        ...org.gatewayEnv,
        CLAWQL_API_BASE_URL: provider.baseUrl,
        CLAWQL_OAUTH_SLACK_CLIENT_ID: "slack-client",
        CLAWQL_OAUTH_SLACK_CLIENT_SECRET: "slack-client-secret",
        CLAWQL_OAUTH_SLACK_TOKEN_URL: `${provider.baseUrl}/oauth/token`,
        VAULT_KUBERNETES_ROLE: "clawql-gateway",
        VAULT_KUBERNETES_JWT: vault.serviceAccountJwt("clawql-gateway"),
      };
      console.error = (...args: unknown[]) => {
        consoleLogs.push(args.map(String).join(" "));
      };
      adminToken = await org.signIn("user-ana", { role: "Billing admin" });
      apiKey = (await org.issueKey(adminToken)).secret;
      gateway = await startGateway({ env: gatewayEnv });
    }, 180_000);

    afterAll(async () => {
      console.error = originalConsoleError;
      await gateway?.close();
      await provider?.close();
      await vault?.root("DELETE", `secret/metadata/${secretPath}`);
      await vault?.root("DELETE", `secret/metadata/clawql/orgs/${ORG}/audit-key`);
      await vault?.close();
      await org?.close();
      await releaseStatePostgresTestLock();
    });

    beforeEach(() => {
      vault.mode = "up";
      provider.requests.length = 0;
      provider.intercept = undefined;
    });

    it("VLT-01: the gateway signs in to Vault with Kubernetes auth and refuses to start when Vault is down, sealed or refuses it", async () => {
      expect(gateway.logs()).toContain("Vault auth mode: kubernetes");
      expect(vault.requests).toContainEqual({
        method: "POST",
        path: `auth/${vault.authMount}/login`,
        status: 200,
      });

      const refusedBoot = async (env: NodeJS.ProcessEnv): Promise<GatewayBootError> => {
        const failure = await startGateway({ env: { ...gatewayEnv, ...env } }).then(
          async (started) => {
            await started.close();
            return null;
          },
          (cause: unknown) => cause
        );
        expect(failure).toBeInstanceOf(GatewayBootError);
        return failure as GatewayBootError;
      };

      vault.mode = "down";
      const down = await refusedBoot({});
      expect(down.exitCode).toBe(1);
      expect(down.logs).toContain("Vault is not usable");
      expect(down.logs).toContain("VAULT_ADDR");

      vault.mode = "sealed";
      expect((await refusedBoot({})).logs).toContain("Vault is sealed");

      vault.mode = "up";
      const wrongAccount = await refusedBoot({
        VAULT_KUBERNETES_JWT: vault.serviceAccountJwt("clawql-console"),
      });
      expect(wrongAccount.logs).toContain("Vault Kubernetes login failed HTTP 403");
    }, 180_000);

    it("SEC-10: a hosted production gateway boots without a security warning and refuses to run with enforcement off", async () => {
      expect(gateway.logs()).toContain("Streamable HTTP MCP listening");
      expect(gateway.logs()).not.toContain("SECURITY WARNING");
      const refused = await startGateway({
        env: { ...gatewayEnv, CLAWQL_ALLOW_NO_ENFORCEMENT: "1" },
      }).then(
        async (started) => {
          await started.close();
          return null;
        },
        (cause: unknown) => cause
      );
      expect(refused).toBeInstanceOf(GatewayBootError);
      expect((refused as GatewayBootError).logs).toContain("CLAWQL_ALLOW_NO_ENFORCEMENT");
    }, 60_000);

    it("VLT-02, VLT-04: tokens saved in Connections reach Vault only, and GitHub and Slack calls use them", async () => {
      const githubToken = `ghp_${randomBytes(12).toString("hex")}`;
      const slackToken = `xoxb-${randomBytes(12).toString("hex")}`;
      provider.validTokens.add(githubToken).add(slackToken);

      const githubAccount = await addGithub(githubToken);
      const slack = await connect(adminToken, {
        action: "add_account",
        providerId: "slack",
        secret: slackToken,
      });
      expect(slack.status).toBe(200);
      expect(slack.text).not.toContain(slackToken);

      const stored = await vault.root("GET", `secret/data/${secretPath}`);
      const secrets = (
        stored.body as unknown as { data: { data: { secrets: Record<string, string> } } }
      ).data.data.secrets;
      expect(Object.keys(secrets)).toContain(githubAccount);
      expect(Object.keys(secrets)).toHaveLength(2);

      const repos = await listRepos();
      expect(repos.status).toBe(200);
      expect(repos.text).toContain("acme/robots");
      expect(provider.requests.at(-1)).toMatchObject({
        path: "/user/repos",
        authorization: `Bearer ${githubToken}`,
      });

      const channels = await callTool({ baseUrl: gateway.baseUrl, apiKey }, "execute", {
        operationId: "conversations_list",
        args: {},
      });
      expect(channels.text).toContain("C_GENERAL");
      expect(provider.requests.at(-1)).toMatchObject({
        path: "/conversations.list",
        authorization: `Bearer ${slackToken}`,
      });

      const caller = { orgId: ORG, actor: "user-ana" };
      expect(await gatewayToolAudit()).toEqual([
        { ...caller, type: "TOOL_CALL_ATTEMPT", operationId: LIST_REPOS, ok: undefined },
        { ...caller, type: "TOOL_CALL_RESULT", operationId: LIST_REPOS, ok: true },
        { ...caller, type: "TOOL_CALL_ATTEMPT", operationId: "conversations_list", ok: undefined },
        { ...caller, type: "TOOL_CALL_RESULT", operationId: "conversations_list", ok: true },
      ]);

      for (const home of [org.consoleHome, org.gatewayHome]) {
        for (const file of await listDiskFilesRecursive(home)) {
          const bytes = await readFile(join(home, file), "utf8");
          for (const secret of [githubToken, slackToken]) {
            expect(bytes, `${file} on disk`).not.toContain(secret);
          }
          for (const ciphertext of Object.values(secrets)) {
            expect(bytes, `${file} on disk`).not.toContain(ciphertext);
          }
        }
      }
      for (const log of [gateway.logs(), consoleLogs.join("\n")]) {
        expect(log).not.toContain(githubToken);
        expect(log).not.toContain(slackToken);
      }
    }, 60_000);

    it("VLT-09: rotating makes a new Vault version and the next call sends only the new token", async () => {
      const oldToken = `ghp_old_${randomBytes(12).toString("hex")}`;
      const newToken = `ghp_new_${randomBytes(12).toString("hex")}`;
      provider.validTokens.add(oldToken).add(newToken);
      const accountId = await addGithub(oldToken);
      expect((await listRepos()).text).toContain("acme/robots");
      expect(provider.requests.at(-1)!.authorization).toBe(`Bearer ${oldToken}`);
      const before = Math.max(...Object.keys(await vaultVersions()).map(Number));

      const rotated = await connect(adminToken, {
        action: "rotate",
        providerId: "github",
        accountId,
        secret: newToken,
      });
      expect(rotated.status).toBe(200);
      expect(Math.max(...Object.keys(await vaultVersions()).map(Number))).toBe(before + 1);

      provider.requests.length = 0;
      expect((await listRepos()).text).toContain("acme/robots");
      expect(provider.requests.map((r) => r.authorization)).toEqual([`Bearer ${newToken}`]);
    }, 60_000);

    it("VLT-10: a token GitHub revoked gives a clear tool error and marks the connection until it works again", async () => {
      const token = `ghp_revoked_${randomBytes(12).toString("hex")}`;
      provider.validTokens.add(token);
      const accountId = await addGithub(token);
      expect((await connection("github"))!.status).toBe("connected");

      provider.validTokens.delete(token);
      const refused = await listRepos();
      expect(refused.text).toContain("REST HTTP 401");
      expect(refused.text).toContain("Bad credentials");
      expect(refused.text).not.toContain(token);
      expect((await gatewayToolAudit()).at(-1)).toEqual({
        type: "TOOL_CALL_RESULT",
        orgId: ORG,
        actor: "user-ana",
        operationId: LIST_REPOS,
        ok: false,
      });

      const marked = await connection("github");
      expect(marked!.status).toBe("needs-attention");
      expect(marked!.accounts.find((a) => a.id === accountId)).toMatchObject({
        detail: expect.stringContaining("Rejected by GitHub"),
        action: "reconnect",
      });

      const replacement = `ghp_replacement_${randomBytes(12).toString("hex")}`;
      provider.validTokens.add(replacement);
      await connect(adminToken, {
        action: "rotate",
        providerId: "github",
        accountId,
        secret: replacement,
      });
      expect((await connection("github"))!.status).toBe("connected");
      expect((await listRepos()).text).toContain("acme/robots");
    }, 60_000);

    it("VLT-08: an expired sign-in token is refreshed by the gateway with its own client, and the call succeeds", async () => {
      const refreshToken = `xoxe-1-${randomBytes(12).toString("hex")}`;
      const freshToken = `xoxe.xoxp-${randomBytes(12).toString("hex")}`;
      provider.intercept = (req, res) => {
        if (req.path !== "/oauth/token") return false;
        const form = new URLSearchParams(req.body);
        const ok =
          form.get("grant_type") === "refresh_token" &&
          form.get("refresh_token") === refreshToken &&
          form.get("client_id") === "slack-client" &&
          form.get("client_secret") === "slack-client-secret";
        res.setHeader("content-type", "application/json");
        res.statusCode = ok ? 200 : 400;
        if (ok) provider.validTokens.add(freshToken);
        res.end(
          JSON.stringify(
            ok ? { access_token: freshToken, expires_in: 43_200 } : { error: "invalid_client" }
          )
        );
        return true;
      };
      const session = (await requireManagedAdminSession(
        managedRequest(adminToken, { method: "GET" })
      )) as { ok: true; session: ManagedSession };
      const existing = await connection("slack");
      for (const account of existing?.accounts ?? []) {
        await DELETE(
          managedRequest(adminToken, {
            method: "DELETE",
            body: JSON.stringify({ accountId: account.id }),
          })
        );
      }
      await Effect.runPromise(
        upsertOAuthConnectionAccountEffect({
          session: session.session,
          providerId: "slack",
          token: {
            accessToken: "xoxe.xoxp-expired",
            refreshToken,
            tokenType: "Bearer",
            scope: "channels:read",
            expiresAtMs: Date.now() - 60_000,
          },
        })
      );
      const before = Math.max(...Object.keys(await vaultVersions()).map(Number));

      const channels = () =>
        callTool({ baseUrl: gateway.baseUrl, apiKey }, "execute", {
          operationId: "conversations_list",
          args: {},
        });
      expect((await channels()).text).toContain("C_GENERAL");
      expect((await channels()).text).toContain("C_GENERAL");
      expect(provider.requests.map((r) => [r.path, r.authorization])).toEqual([
        ["/oauth/token", ""],
        ["/conversations.list", `Bearer ${freshToken}`],
        ["/conversations.list", `Bearer ${freshToken}`],
      ]);
      expect(Math.max(...Object.keys(await vaultVersions()).map(Number))).toBe(before + 1);
    }, 60_000);

    it("VLT-06, VLT-07: OAuth uses PKCE and the console origin, is tied to the session, and works once", async () => {
      // Cloud offers no OAuth provider today, so the flow itself runs self-hosted.
      delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      process.env.CLAWQL_CONSOLE_ORIGIN = "https://console.example.test";
      process.env.CLAWQL_OAUTH_GOOGLE_CLIENT_ID = "google-client";
      process.env.CLAWQL_OAUTH_GOOGLE_CLIENT_SECRET = "google-client-secret";
      process.env.CLAWQL_OAUTH_GOOGLE_TOKEN_URL = `${provider.baseUrl}/oauth/token`;
      const accessToken = `ya29.${randomBytes(12).toString("hex")}`;
      let expectedChallenge = "";
      provider.intercept = (req, res) => {
        const verifier = new URLSearchParams(req.body).get("code_verifier") ?? "";
        const ok = createHash("sha256").update(verifier).digest("base64url") === expectedChallenge;
        res.statusCode = ok ? 200 : 400;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(ok ? { access_token: accessToken, expires_in: 3600 } : {}));
        return true;
      };
      const localSecrets = async () => {
        const res = await vault.root("GET", "secret/data/clawql/orgs/local/connection-secrets");
        if (res.status === 404) return {};
        return (res.body as unknown as { data: { data: { secrets: Record<string, string> } } }).data
          .data.secrets;
      };
      const finish = async (token: string, state: string) => {
        const url = `https://attacker.example.test/api/managed/connections/oauth/callback?code=c1&state=${state}`;
        const res = await oauthCallback(
          new Request(url, { headers: managedRequest(token, { method: "GET" }).headers })
        );
        const location = new URL(res.headers.get("location") ?? "");
        expect(location.origin).toBe("https://console.example.test");
        return location.searchParams;
      };
      try {
        const started = await connect(adminToken, { action: "oauth_start", providerId: "google" });
        expect(started.status, started.text).toBe(200);
        const { authorizationUrl, state } = started.json as unknown as {
          authorizationUrl: string;
          state: string;
        };
        const authorize = new URL(authorizationUrl).searchParams;
        expect(authorize.get("code_challenge_method")).toBe("S256");
        expect(authorize.get("redirect_uri")).toBe(
          "https://console.example.test/api/managed/connections/oauth/callback"
        );
        expect(authorize.get("state")).toBe(state);
        expectedChallenge = authorize.get("code_challenge")!;

        expect((await finish(adminToken, "a-state-we-never-issued")).get("reason")).toBe(
          "invalid_state"
        );
        const otherSession = await org.signIn("user-other-admin", { role: "Billing admin" });
        expect((await finish(otherSession, state)).get("reason")).toBe("state_session_mismatch");
        expect(provider.requests).toEqual([]);
        expect(await localSecrets()).toEqual({});

        expect((await finish(adminToken, state)).get("oauth")).toBe("connected");
        const stored = await localSecrets();
        const [accountId] = Object.keys(stored);
        expect(
          decryptConnectionSecret(stored[accountId!]!, process.env, {
            orgId: ORG,
            accountId: accountId!,
          })
        ).toContain(accessToken);

        expect((await finish(adminToken, state)).get("reason")).toBe("invalid_state");
        expect(await localSecrets()).toEqual(stored);
        expect(provider.requests).toHaveLength(1);
      } finally {
        await vault.root("DELETE", "secret/metadata/clawql/orgs/local/connection-secrets");
        process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
      }

      provider.requests.length = 0;
      const onCloud = new Request(
        "https://console.example.test/api/managed/connections/oauth/callback?code=c1&state=made-up",
        { headers: managedRequest(adminToken, { method: "GET" }).headers }
      );
      const refused = await oauthCallback(onCloud);
      expect(new URL(refused.headers.get("location")!).searchParams.get("reason")).toBe(
        "invalid_state"
      );
      expect(provider.requests).toEqual([]);
    }, 60_000);

    it("VLT-13, VLT-14: a member cannot add, rotate or remove, and an old sign-in is asked to sign in again", async () => {
      const accountId = await addGithub(`ghp_${randomBytes(12).toString("hex")}`);
      const versionsBefore = Object.keys(await vaultVersions()).length;
      const max = await org.signIn("user-max", { role: "Member" });
      for (const body of [
        { action: "enable", providerId: "linear" },
        { action: "add_account", providerId: "github", secret: "ghp_from_a_member" },
        { action: "rotate", providerId: "github", accountId, secret: "ghp_from_a_member" },
        { action: "oauth_start", providerId: "slack" },
      ]) {
        const res = await connect(max, body);
        expect(res.status, body.action).toBe(403);
      }
      const removed = await DELETE(
        managedRequest(max, { method: "DELETE", body: JSON.stringify({ accountId }) })
      );
      expect(removed.status).toBe(403);

      const stale = await org.signIn("user-ana", { role: "Billing admin", authAgeSeconds: 361 });
      for (const body of [
        { action: "add_account", providerId: "github", secret: "ghp_from_a_stale_session" },
        {
          action: "rotate",
          providerId: "github",
          accountId,
          secret: "ghp_from_a_stale_session",
        },
      ]) {
        const res = await connect(stale, body);
        expect(res.status, body.action).toBe(401);
        expect(res.json).toMatchObject({ code: "reauthentication_required" });
      }
      expect(Object.keys(await vaultVersions())).toHaveLength(versionsBefore);
    }, 60_000);

    it("VLT-17: with Vault sealed or down the call is refused before anything is sent, even after the cache expires", async () => {
      const token = `ghp_${randomBytes(12).toString("hex")}`;
      provider.validTokens.add(token);
      await addGithub(token);
      expect((await listRepos()).text).toContain("acme/robots");

      for (const mode of ["sealed", "down"] as const) {
        vault.mode = mode;
        // Older than the gateway's 15 second credential cache.
        await new Promise((resolve) => setTimeout(resolve, 15_500));
        provider.requests.length = 0;
        const refused = await listRepos();
        expect(refused.text, mode).toContain("The saved github credential could not be read");
        expect(refused.text).not.toContain(token);
        expect(provider.requests, mode).toEqual([]);

        vault.mode = "up";
        expect((await listRepos()).text, `after ${mode}`).toContain("acme/robots");
      }
    }, 90_000);

    it("VLT-11: after removal later calls send no credential and Vault no longer returns it", async () => {
      const token = `ghp_${randomBytes(12).toString("hex")}`;
      provider.validTokens.add(token);
      const list = (await connection("github"))!;
      for (const account of list.accounts) {
        const res = await DELETE(
          managedRequest(adminToken, {
            method: "DELETE",
            body: JSON.stringify({ accountId: account.id }),
          })
        );
        expect(res.status).toBe(200);
      }
      const accountId = await addGithub(token);
      expect((await listRepos()).text).toContain("acme/robots");
      const removed = await DELETE(
        managedRequest(adminToken, { method: "DELETE", body: JSON.stringify({ accountId }) })
      );
      expect(removed.status).toBe(200);

      provider.requests.length = 0;
      expect((await listRepos()).text).toContain("REST HTTP 401");
      expect(provider.requests.map((r) => r.authorization)).toEqual([""]);
      const latest = await vault.root("GET", `secret/data/${secretPath}`);
      expect(JSON.stringify(latest.body)).not.toContain(accountId);
    }, 60_000);

    it("INF-01, INF-13: a model key is kept in Vault and answers a chat, and after removal chats stop cleanly", async () => {
      const key = `sk-test-${randomBytes(12).toString("hex")}`;
      provider.intercept = async (request, res) => {
        if (request.authorization !== `Bearer ${key}`) return false;
        if (request.path === "/models") {
          res.end(JSON.stringify({ data: [{ id: "acme-model" }] }));
          return true;
        }
        res.setHeader("content-type", "text/event-stream");
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello Ana" } }] })}\n\n`
        );
        res.end("data: [DONE]\n\n");
        return true;
      };
      const openai = async () => {
        const res = await listChats(managedRequest(adminToken, { method: "GET" }));
        expect(res.status).toBe(200);
        const list = (await res.json()) as {
          providers: { id: string; available: boolean; models: string[]; reason: string | null }[];
        };
        return list.providers.find((row) => row.id === "openai");
      };
      const chat = () =>
        sendChat(
          managedRequest(adminToken, {
            method: "POST",
            body: JSON.stringify({
              prompt: "Say hello",
              providerId: "openai",
              modelId: "acme-model",
            }),
          })
        );
      expect(await openai()).toMatchObject({ available: false, reason: "Add your API key" });

      const added = await connect(adminToken, {
        action: "add_account",
        providerId: "openai",
        secret: key,
      });
      expect(added.status, added.text).toBe(200);
      expect(added.text).not.toContain(key);
      const accountId = (added.json as unknown as { account: { id: string } }).account.id;
      expect(await openai()).toMatchObject({ available: true, models: ["acme-model"] });
      const stored = await vault.root("GET", `secret/data/${secretPath}`);
      const secrets = (
        stored.body as unknown as {
          data: { data: { secrets: Record<string, string> } };
        }
      ).data.data;
      expect(JSON.stringify(secrets)).toContain(accountId);
      for (const file of await listDiskFilesRecursive(org.consoleHome)) {
        expect(await readFile(file, "utf8").catch(() => ""), file).not.toContain(key);
      }

      const answered = await chat();
      expect(answered.status, await answered.clone().text()).toBe(200);
      const { session } = (await answered.json()) as { session: { id: string } };
      await expect
        .poll(
          async () => {
            const url = `http://127.0.0.1:3040/api/managed/agent-chat?sessionId=${session.id}`;
            const res = await listChats(new Request(url, managedRequest(adminToken)));
            return res.text();
          },
          { timeout: 10_000 }
        )
        .toContain("Hello Ana");

      const removed = await DELETE(
        managedRequest(adminToken, { method: "DELETE", body: JSON.stringify({ accountId }) })
      );
      expect(removed.status).toBe(200);
      const latest = await vault.root("GET", `secret/data/${secretPath}`);
      expect(JSON.stringify(latest.body)).not.toContain(accountId);
      provider.requests.length = 0;
      expect(await openai()).toMatchObject({ available: false, reason: "Add your API key" });
      const refused = await chat();
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
      expect(await refused.text()).toContain("Add your API key");
      expect(provider.requests).toEqual([]);
    }, 60_000);

    it("VLT-18: Vault's audit log has every secret read and write we made", async () => {
      const count = (rows: readonly string[]) => {
        const out: Record<string, number> = {};
        for (const row of rows) out[row] = (out[row] ?? 0) + 1;
        return out;
      };
      const isSecret = (path: string) => path.startsWith("secret/");
      const made = vault.requests
        .filter((r) => isSecret(r.path) && r.status !== 503)
        .map(
          (r) =>
            `${r.method === "GET" ? "read" : r.method === "DELETE" ? "delete" : "write"} ${r.path}`
        );
      const logged = vault
        .audit()
        .filter(
          (e) =>
            e.type === "response" &&
            isSecret(e.path) &&
            e.policies.some((p) => /^clawql-(console|gateway)-/.test(p))
        )
        .map(
          (e) =>
            `${e.operation === "read" ? "read" : e.operation === "delete" ? "delete" : "write"} ${e.path}`
        );
      expect(made.filter((m) => m.startsWith("read")).length).toBeGreaterThan(5);
      expect(made.filter((m) => m.startsWith("write")).length).toBeGreaterThan(5);
      expect(count(logged)).toEqual(count(made));
    });
  }
);
