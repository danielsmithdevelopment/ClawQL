/**
 * Hosted multi-tenant mode always has CLAWQL_MCP_OAUTH_SIGNING_SECRET for Agent Chat
 * turn tokens. That secret alone must not start the MCP OAuth server.
 */
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetSpecCache } from "clawql-api";
import {
  createIssuedApiKeyStore,
  mintAgentChatTurnTokenEffect,
  resolveAtrClaimsFromHeadersEffect,
} from "clawql-auth";
import { createOrg } from "clawql-payments";

import { resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import {
  buildNonMcpGatewayAuthConfig,
  resetClawqlGatewayAuthForTests,
} from "../composition/gateway-auth.js";
import { resetSchemaFieldCache } from "../mcp/tools.js";
import { createMcpHttpApp } from "../server-http.js";

const here = dirname(fileURLToPath(import.meta.url));
const minimalSpec = join(here, "../test-utils/fixtures/minimal-petstore.json");
const ORG = "org_oauth_gate";
const SECRET = "hosted-gate-signing-secret-at-least-32-bytes";

const DISCOVERY = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-authorization-server",
];
const OAUTH_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ["GET", "/oauth/authorize"],
  ["POST", "/oauth/token"],
  ["POST", "/oauth/revoke"],
  ["GET", "/oauth/ema/orgs"],
  ["GET", `/oauth/ema/orgs/${ORG}`],
  ["PUT", `/oauth/ema/orgs/${ORG}`],
  ["DELETE", `/oauth/ema/orgs/${ORG}`],
  ["GET", "/oauth/ema/clients"],
  ["PUT", "/oauth/ema/clients/some-client"],
  ["DELETE", "/oauth/ema/clients/some-client"],
  ["POST", "/oauth/id-jag/issue"],
];

const ENV_KEYS = [
  "CLAWQL_SPEC_PATH",
  "CLAWQL_PROVIDER",
  "CLAWQL_SPEC_PATHS",
  "CLAWQL_BUNDLED_PROVIDERS",
  "CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE",
  "CLAWQL_MCP_SESSION_IDLE_MS",
  "CLAWQL_HTTP_SKIP_GRAPHQL",
  "CLAWQL_HTTP_SKIP_PAYMENTS",
  "CLAWQL_AUTH_MODE",
  "CLAWQL_MCP_OAUTH",
  "CLAWQL_MCP_OAUTH_ENABLED",
  "CLAWQL_MCP_OAUTH_SIGNING_SECRET",
  "CLAWQL_MCP_OAUTH_ISSUER",
  "CLAWQL_HOME",
  "CLAWQL_API_KEY",
  "CLAWQL_AUTH_API_KEY_STORE_PATH",
  "CLAWQL_MANAGED_MULTI_TENANT",
  "CLAWQL_MANAGED_ORG_ID",
  "CLAWQL_CREDITS_ENABLED",
  "CLAWQL_SECRET_STORE",
  "CLAWQL_SYNC_AUTO",
  "CLAWQL_SYNC_AUTO_PULL_ON_START",
] as const;

describe("MCP OAuth server and the shared signing secret", { timeout: 60_000 }, () => {
  const saved: Record<string, string | undefined> = {};
  let home = "";
  let servers: Server[] = [];

  const reset = () => {
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
  };

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    home = await mkdtemp(join(tmpdir(), "clawql-oauth-gate-"));
    Object.assign(process.env, {
      CLAWQL_SPEC_PATH: minimalSpec,
      CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE: "1",
      CLAWQL_MCP_SESSION_IDLE_MS: "0",
      CLAWQL_HTTP_SKIP_GRAPHQL: "1",
      CLAWQL_HTTP_SKIP_PAYMENTS: "1",
      CLAWQL_SECRET_STORE: "memory",
      CLAWQL_SYNC_AUTO: "0",
      CLAWQL_SYNC_AUTO_PULL_ON_START: "0",
      CLAWQL_AUTH_MODE: "apiKey",
      CLAWQL_HOME: home,
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
    });
    reset();
  });

  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    servers = [];
    for (const key of ENV_KEYS) {
      const v = saved[key];
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    reset();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function useHostedMode(): Promise<void> {
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    await createOrg({
      orgId: ORG,
      billingAdminTenantId: "gate-admin",
      billingAdminEmail: "gate-admin@example.test",
      planId: "internal",
    });
  }

  async function issueKey(scope: string[]): Promise<string> {
    await mkdir(join(home, "orgs", ORG, "Auth"), { recursive: true });
    const store = createIssuedApiKeyStore({
      path: join(home, "orgs", ORG, "Auth", "api-keys.json"),
    });
    const issued = await Effect.runPromise(
      store.issue({ subjectId: "user-gate", orgId: ORG, role: "operator", scope })
    );
    return issued.secret;
  }

  async function turnToken(): Promise<string> {
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: ORG,
        sessionId: "acs_gate",
        actorSub: "user-gate",
        env: process.env,
      })
    );
    return minted.accessToken;
  }

  async function startGateway(): Promise<string> {
    resetClawqlGatewayAuthForTests();
    const app = await createMcpHttpApp({
      mcpPath: "/mcp",
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
    });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers.push(server);
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    return `http://127.0.0.1:${addr.port}`;
  }

  const auth = (token?: string): Record<string, string> =>
    token ? { authorization: `Bearer ${token}` } : {};

  const status = async (base: string, method: string, path: string, token?: string) =>
    (await fetch(`${base}${path}`, { method, headers: auth(token), redirect: "manual" })).status;

  const rpc = (base: string, token: string, method: string, params: unknown, sid?: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...auth(token),
        ...(sid ? { "mcp-session-id": sid } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  async function openSession(base: string, token: string): Promise<string> {
    const res = await rpc(base, token, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "oauth-gate", version: "1.0.0" },
    });
    expect(res.status).toBe(200);
    const sid = res.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();
    return sid!;
  }

  it("accepts a turn token on /mcp in hosted mode and lists tools", async () => {
    await useHostedMode();
    const base = await startGateway();
    const token = await turnToken();
    const sid = await openSession(base, token);
    const list = await rpc(base, token, "tools/list", {}, sid);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toContain("search");
  });

  it("keeps discovery and /oauth routes at 404 in hosted mode", async () => {
    await useHostedMode();
    const base = await startGateway();
    for (const path of DISCOVERY) {
      expect(await status(base, "GET", path), path).toBe(404);
    }
    for (const [method, path] of OAUTH_ROUTES) {
      expect(await status(base, method, path), `${method} ${path}`).toBe(404);
    }
    const unauthenticated = await rpc(base, "", "ping", {});
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("www-authenticate")).toBeNull();
  });

  it("does not let an issued ema:admin key reach /oauth/ema/orgs in hosted mode", async () => {
    await useHostedMode();
    const key = await issueKey(["execute", "search", "memory", "ema:admin"]);
    const base = await startGateway();
    // The key itself is valid, and ordinary keys still work beside turn tokens.
    await openSession(base, key);
    expect(await status(base, "GET", "/oauth/ema/orgs", key)).toBe(404);

    for (const flag of ["CLAWQL_MCP_OAUTH_ENABLED", "CLAWQL_MCP_OAUTH"]) {
      process.env[flag] = "1";
      const enabled = await startGateway();
      for (const path of DISCOVERY) {
        expect(await status(enabled, "GET", path), `${flag} ${path}`).toBe(200);
      }
      expect(await status(enabled, "GET", "/oauth/ema/orgs", key)).toBe(200);
      delete process.env[flag];
    }
  });

  it("refuses a hosted turn token outside the MCP endpoint", async () => {
    await useHostedMode();
    delete process.env.CLAWQL_HTTP_SKIP_PAYMENTS;
    const key = await issueKey(["execute", "search", "memory"]);
    const base = await startGateway();
    const token = await turnToken();
    // Hosted gateways no longer serve /credits at all, so it answers 404 before auth.
    expect(await status(base, "GET", "/credits", token)).toBe(404);
    expect(await status(base, "GET", "/health", token)).toBe(401);
    expect(await status(base, "POST", "/webmcp-draft/bound-execute", token)).toBe(401);
    expect(await status(base, "GET", "/health", key)).toBe(200);
    expect(await status(base, "POST", "/mcp/discover", token)).toBe(200);

    expect(await status(base, "GET", "/HEALTH", token)).toBe(401);
    expect(await status(base, "GET", "/health?path=/mcp", token)).toBe(401);
    expect(await status(base, "GET", "/mcp", token)).not.toBe(401);
    expect(await status(base, "DELETE", "/mcp", token)).not.toBe(401);

    // gRPC uses this config too.
    const refused = await Effect.runPromiseExit(
      resolveAtrClaimsFromHeadersEffect(auth(token), buildNonMcpGatewayAuthConfig(process.env))
    );
    expect(refused._tag).toBe("Failure");
  });

  it("still starts the OAuth server from the secret alone when self-hosted", async () => {
    process.env.CLAWQL_API_KEY = "self-hosted-key";
    const base = await startGateway();
    for (const path of DISCOVERY) {
      expect(await status(base, "GET", path), path).toBe(200);
    }
    expect(await status(base, "GET", "/oauth/ema/orgs", "self-hosted-key")).toBe(200);

    const token = await turnToken();
    expect(await status(base, "GET", "/health", token)).toBe(200);
    resetClawqlGatewayAuthForTests();
    const claims = await Effect.runPromise(
      resolveAtrClaimsFromHeadersEffect(auth(token), buildNonMcpGatewayAuthConfig(process.env))
    );
    expect(claims.orgId).toBe(ORG);
  });
});
