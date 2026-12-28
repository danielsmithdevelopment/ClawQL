/**
 * T36 — Streamable HTTP MCP cross-organization session isolation regression tests.
 *
 * Verifies that an authenticated caller from Org B cannot hijack (POST),
 * eavesdrop on SSE (GET), or terminate (DELETE) an active MCP session
 * initialized by Org A, and that Org A's session remains intact.
 */
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getClawqlOptionalToolFlags, resetSpecCache } from "clawql-api";
import { mintAgentChatTurnTokenEffect } from "clawql-auth";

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

describe("T36 — MCP Streamable HTTP cross-org session isolation", { timeout: 60_000 }, () => {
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
  ] as const;

  beforeEach(() => {
    for (const key of keys) {
      saved[key] = process.env[key];
    }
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
    delete process.env.CLAWQL_PROVIDER;
    delete process.env.CLAWQL_SPEC_PATHS;
    delete process.env.CLAWQL_BUNDLED_PROVIDERS;
    resetSpecCache();
    resetSchemaFieldCache();
    resetClawqlApiForTests();
    resetClawqlGatewayAuthForTests();
  });

  afterEach(() => {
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

  it("refuses Org B POST, GET, and DELETE against Org A's mcp-session-id (403) while Org A stays alive", async () => {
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
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected TCP address");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const tokA = await Effect.runPromise(
        mintAgentChatTurnTokenEffect({
          orgId: "org_t36_alpha",
          sessionId: "acs_t36_alpha",
          actorSub: "user-alpha",
          env: process.env,
        })
      );
      const tokB = await Effect.runPromise(
        mintAgentChatTurnTokenEffect({
          orgId: "org_t36_beta",
          sessionId: "acs_t36_beta",
          actorSub: "user-beta",
          env: process.env,
        })
      );

      const initRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: ACCEPT,
          authorization: `Bearer ${tokA.accessToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "t36-alpha", version: "1.0.0" },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get("mcp-session-id");
      expect(sessionId).toBeTruthy();

      // Org B attempts POST with Org A's mcp-session-id (session hijack)
      const hijackPost = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: ACCEPT,
          authorization: `Bearer ${tokB.accessToken}`,
          "mcp-session-id": sessionId!,
          "x-clawql-org-id": "org_t36_alpha",
          "x-clawql-tenant-id": "org_t36_alpha",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      });
      expect(hijackPost.status).toBe(403);

      // Org B attempts GET SSE attach with Org A's mcp-session-id
      const hijackGet = await fetch(`${base}/mcp`, {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${tokB.accessToken}`,
          "mcp-session-id": sessionId!,
        },
      });
      expect(hijackGet.status).toBe(403);

      // Org B attempts DELETE teardown with Org A's mcp-session-id
      const hijackDelete = await fetch(`${base}/mcp`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${tokB.accessToken}`,
          "mcp-session-id": sessionId!,
        },
      });
      expect(hijackDelete.status).toBe(403);

      // Org A's session is still alive and serves Org A
      const ownerPost = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: ACCEPT,
          authorization: `Bearer ${tokA.accessToken}`,
          "mcp-session-id": sessionId!,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/list",
          params: {},
        }),
      });
      expect(ownerPost.status).toBe(200);
    } finally {
      await closeHttpServer(server);
    }
  });
});
