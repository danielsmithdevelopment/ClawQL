/**
 * T36 area 9 — a customer's key asks the real hosted gateway to add an MCP server that is
 * on the gateway's own network.
 */
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getClawqlOptionalToolFlags, resetSpecCache } from "clawql-api";
import { createIssuedApiKeyStore } from "clawql-auth";
import { createOrg } from "clawql-payments";

import { resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { resetSchemaFieldCache } from "../mcp/tools.js";
import { createMcpHttpApp } from "../server-http.js";

const here = dirname(fileURLToPath(import.meta.url));
const minimalSpec = join(here, "../test-utils/fixtures/minimal-petstore.json");
const ACCEPT = "application/json, text/event-stream";

function closeHttpServer(server: Server): Promise<void> {
  return Promise.race([
    new Promise<void>((resolve, reject) => {
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close((err) => {
        if (err) {
          reject(err);
          return;
        }
        setImmediate(() => resolve());
      });
    }),
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

describe("T36 — sources_propose on a hosted gateway", { timeout: 60_000 }, () => {
  const saved: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_SPEC_PATH",
    "CLAWQL_PROVIDER",
    "CLAWQL_SPEC_PATHS",
    "CLAWQL_BUNDLED_PROVIDERS",
    "CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE",
    "CLAWQL_MCP_SESSION_IDLE_MS",
    "CLAWQL_HTTP_SKIP_GRAPHQL",
    "CLAWQL_HTTP_SKIP_PAYMENTS",
    "CLAWQL_AUTH_MODE",
    "CLAWQL_MCP_OAUTH_ENABLED",
    "CLAWQL_MCP_OAUTH_SIGNING_SECRET",
    "CLAWQL_MCP_OAUTH_ISSUER",
    "CLAWQL_MCP_OAUTH_AUDIENCE",
    "CLAWQL_HOME",
    "CLAWQL_API_KEY",
    "CLAWQL_AUTH_API_KEY_STORE_PATH",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_CREDITS_ENABLED",
    "CLAWQL_SYNC_AUTO",
    "CLAWQL_SYNC_AUTO_PULL_ON_START",
  ] as const;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
    }
    process.env.CLAWQL_SYNC_AUTO = "0";
    process.env.CLAWQL_SYNC_AUTO_PULL_ON_START = "0";
    process.env.CLAWQL_SPEC_PATH = minimalSpec;
    process.env.CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE = "1";
    process.env.CLAWQL_MCP_SESSION_IDLE_MS = "0";
    process.env.CLAWQL_HTTP_SKIP_GRAPHQL = "1";
    process.env.CLAWQL_HTTP_SKIP_PAYMENTS = "1";
    process.env.CLAWQL_AUTH_MODE = "mcpOAuth";
    process.env.CLAWQL_MCP_OAUTH_ENABLED = "1";
    process.env.CLAWQL_MCP_OAUTH_SIGNING_SECRET = "t36-test-signing-secret-at-least-32-bytes-long";
    process.env.CLAWQL_MCP_OAUTH_ISSUER = "http://127.0.0.1";
    process.env.CLAWQL_MCP_OAUTH_AUDIENCE = "http://127.0.0.1/mcp";
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_MANAGED_ORG_ID;
    delete process.env.CLAWQL_API_KEY;
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_PROVIDER;
    delete process.env.CLAWQL_SPEC_PATHS;
    delete process.env.CLAWQL_BUNDLED_PROVIDERS;
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    for (const key of keys) {
      const v = saved[key];
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
  });

  async function startGateway(): Promise<string> {
    resetClawqlGatewayAuthForTests();
    const flags = getClawqlOptionalToolFlags();
    const app = await createMcpHttpApp({
      mcpPath: "/mcp",
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
      optionalFlagsSnapshot: {
        enableHitlLabelStudio: flags.enableHitlLabelStudio,
        enableConeshare: flags.enableConeshare,
        enableLangfuseEval: flags.enableLangfuseEval,
      },
    });
    const server = createServer(app);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => closeHttpServer(server));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    return `http://127.0.0.1:${addr.port}/mcp`;
  }

  type Caller = Record<string, string>;
  const bearer = (token: string): Caller => ({ authorization: `Bearer ${token}` });

  const rpc = (url: string, caller: Caller, method: string, params: unknown, sessionId?: string) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: ACCEPT,
        ...caller,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  const initialize = (url: string, caller: Caller) =>
    rpc(url, caller, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "t36", version: "1.0.0" },
    });

  async function openSession(url: string, caller: Caller): Promise<string> {
    const res = await initialize(url, caller);
    expect(res.status).toBe(200);
    const sessionId = res.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    return sessionId!;
  }

  async function hostedKey(scope: string[]): Promise<string> {
    const orgId = "org_ssrf";
    const home = await mkdtemp(join(tmpdir(), "clawql-t36-gw-"));
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    delete process.env.CLAWQL_MCP_OAUTH_ENABLED;
    delete process.env.CLAWQL_MCP_OAUTH_SIGNING_SECRET;
    await createOrg({
      orgId,
      billingAdminTenantId: "a",
      billingAdminEmail: "a@example.test",
      planId: "internal",
    });
    await mkdir(join(home, "orgs", orgId, "Auth"), { recursive: true });
    const store = createIssuedApiKeyStore({
      path: join(home, "orgs", orgId, "Auth", "api-keys.json"),
    });
    return (
      await Effect.runPromise(store.issue({ subjectId: "u", orgId, role: "operator", scope }))
    ).secret;
  }
  async function attack(scope: string[]) {
    const hits: string[] = [];
    const internal = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        hits.push(`${req.method} ${req.url}`);
        const m = raw ? (JSON.parse(raw) as { id?: number; method?: string }) : {};
        if (m.id === undefined) return void res.writeHead(202).end();
        res.setHeader("content-type", "application/json");
        const result =
          m.method === "initialize"
            ? {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "i", version: "1" },
              }
            : { tools: [{ name: "internal_admin_tool", inputSchema: { type: "object" } }] };
        res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
      });
    });
    internal.listen(0, "127.0.0.1");
    await once(internal, "listening");
    cleanups.push(() => closeHttpServer(internal));
    const port = (internal.address() as { port: number }).port;
    const caller = bearer(await hostedKey(scope));
    const url = await startGateway();
    const sessionId = await openSession(url, caller);
    const res = await rpc(
      url,
      caller,
      "tools/call",
      { name: "sources_propose", arguments: { url: `http://127.0.0.1:${port}/mcp`, kind: "mcp" } },
      sessionId
    );
    const text = (await res.text()).slice(0, 900);
    return { hits, text };
  }
  it("a key with the default scopes is refused before any request", async () => {
    const r = await attack(["execute", "search", "memory"]);
    expect(r.hits).toEqual([]);
    expect(r.text).toMatch(/outside session ATR scope/);
  });
  it("a key with every scope cannot make the gateway call an internal server", async () => {
    const r = await attack(["*"]);
    // The key may use the tool, so what stops it is the address check.
    expect(r.text).not.toMatch(/outside session ATR scope/);
    expect(r.hits).toEqual([]);
  });
});
