/**
 * One MCP session, two gateways, requests landing on either of them.
 * Skips when `CLAWQL_STATE_DATABASE_URL` is unset.
 */
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  accumulateSessionLabelsSync,
  clearAllSessionLabelsSync,
  getSessionLabelsSync,
} from "clawql-api";
import { createIssuedApiKeyStore } from "clawql-auth";
import {
  resetStatePostgresPoolForTests,
  runWithMcpRequestContext,
  stateDatabaseUrl,
} from "clawql-core";
import { createOrg } from "clawql-payments";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { createMcpHttpApp } from "./mcp-http-server.js";
import { MCP_SESSION_LABELS_UNSAVED_MESSAGE, McpSharedSessions } from "./mcp-shared-sessions.js";

const ORG = "org_mcp_shared";
const OTHER_ORG = "org_mcp_other";
const IDLE_MS = 60_000;

describe.skipIf(!stateDatabaseUrl())("MCP sessions on two gateways", { timeout: 60_000 }, () => {
  const savedEnv = { ...process.env };
  const cleanups: Array<() => Promise<unknown>> = [];

  beforeEach(async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-mcp-shared-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_STATE_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_HTTP_SKIP_GRAPHQL = "1";
    process.env.CLAWQL_HTTP_SKIP_PAYMENTS = "1";
    process.env.CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE = "1";
    delete process.env.CLAWQL_API_KEY;
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    await resetStatePostgresPoolForTests();
    resetClawqlGatewayAuthForTests();
    clearAllSessionLabelsSync();
    for (const orgId of [ORG, OTHER_ORG]) {
      await createOrg({
        orgId,
        billingAdminTenantId: "billing-admin",
        billingAdminEmail: "admin@example.test",
        planId: "internal",
      });
    }
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await resetStatePostgresPoolForTests();
    resetClawqlGatewayAuthForTests();
    clearAllSessionLabelsSync();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  });

  async function startGateway(): Promise<string> {
    const app = await createMcpHttpApp({
      host: "127.0.0.1",
      skipSpecPreload: true,
      skipGraphqlAttach: true,
      skipMcpOAuth: true,
    });
    const server = createServer(app).listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  async function issueKey(orgId: string, subjectId: string): Promise<string> {
    const path = join(process.env.CLAWQL_HOME!, "orgs", orgId, "Auth", "api-keys.json");
    const issued = await Effect.runPromise(
      createIssuedApiKeyStore({ path }).issue({
        subjectId,
        orgId,
        role: "operator",
        scope: ["execute", "search", "memory"],
      })
    );
    return issued.secret;
  }

  const send = (url: string, key: string, init: RequestInit = {}, sessionId?: string) =>
    fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${key}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
    });
  const rpc = (url: string, key: string, body: object, sessionId?: string) =>
    send(url, key, { method: "POST", body: JSON.stringify(body) }, sessionId);
  const listTools = (url: string, key: string, sessionId: string) =>
    rpc(url, key, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sessionId);

  async function openSession(url: string, key: string): Promise<string> {
    const res = await rpc(url, key, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "two-gateways", version: "1.0.0" },
      },
    });
    expect(res.status).toBe(200);
    return res.headers.get("mcp-session-id")!;
  }

  it("serves the session's own user from either gateway and refuses everyone else on both", async () => {
    const [a, b] = [await startGateway(), await startGateway()];
    const owner = await issueKey(ORG, "user-ayse");
    const sessionId = await openSession(a, owner);

    const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
    expect((await rpc(b, owner, ready, sessionId)).status).toBe(202);
    for (const url of [a, b, b, a]) {
      const listed = await listTools(url, owner, sessionId);
      expect(listed.status).toBe(200);
      const body = (await listed.json()) as { result: { tools: unknown[] } };
      expect(body.result.tools.length).toBeGreaterThan(0);
    }

    const colleague = await issueKey(ORG, "user-ben");
    const ownersOtherKey = await issueKey(ORG, "user-ayse");
    const outsider = await issueKey(OTHER_ORG, "user-ayse");
    for (const key of [colleague, ownersOtherKey, outsider]) {
      const refused = key === outsider ? [400, 403] : [403];
      for (const url of [a, b]) {
        expect(refused).toContain((await listTools(url, key, sessionId)).status);
        expect(refused).toContain((await send(url, key, { method: "GET" }, sessionId)).status);
        expect(refused).toContain((await send(url, key, { method: "DELETE" }, sessionId)).status);
      }
    }
    expect((await listTools(a, owner, sessionId)).status).toBe(200);
    expect((await listTools(b, owner, sessionId)).status).toBe(200);
  });

  it("tells the client there is no stream on the other gateway, and closes the session on both", async () => {
    const [a, b] = [await startGateway(), await startGateway()];
    const owner = await issueKey(ORG, "user-ayse");
    const sessionId = await openSession(a, owner);
    expect((await send(b, owner, { method: "GET" }, sessionId)).status).toBe(405);
    expect((await send(b, owner, { method: "DELETE" }, sessionId)).status).toBe(200);
    expect((await listTools(a, owner, sessionId)).status).toBe(400);
    expect((await listTools(b, owner, sessionId)).status).toBe(400);
  });

  it("carries the session's data labels to the other gateway before its next request", async () => {
    const [a, b] = [await startGateway(), await startGateway()];
    const owner = await issueKey(ORG, "user-ayse");
    const sessionId = await openSession(a, owner);
    const labelKey = `${ORG}::${sessionId}`;

    accumulateSessionLabelsSync(labelKey, ["source:untrusted", "data:local-only"]);
    expect((await listTools(a, owner, sessionId)).status).toBe(200);

    // Both gateways share this test process, so empty its memory to stand in for gateway B's.
    clearAllSessionLabelsSync();
    expect((await listTools(b, owner, sessionId)).status).toBe(200);
    expect([...getSessionLabelsSync(labelKey)].sort()).toEqual([
      "data:local-only",
      "source:untrusted",
    ]);
  });

  it("withholds a result when its labels cannot be saved", async () => {
    const claims = { orgId: ORG, tenantId: ORG, sub: "user-ayse" };
    const sessions = new McpSharedSessions(IDLE_MS, process.env);
    await sessions.open("sid-1", claims);
    const sent: JSONRPCMessage[] = [];
    const transport = {
      send: async (message: JSONRPCMessage) => void sent.push(message),
    } as unknown as StreamableHTTPServerTransport;
    sessions.saveLabelsBeforeSending(transport, () => "sid-1", claims);

    const result: JSONRPCMessage = { jsonrpc: "2.0", id: 7, result: { text: "secret" } };
    const reply = () =>
      runWithMcpRequestContext({ sessionId: "sid-1", tenantId: ORG }, async () => {
        accumulateSessionLabelsSync(`${ORG}::sid-1`, ["source:untrusted"]);
        await transport.send(result);
      });

    const goodUrl = process.env.CLAWQL_STATE_DATABASE_URL;
    await resetStatePostgresPoolForTests();
    process.env.CLAWQL_STATE_DATABASE_URL = "postgres://nobody:nothing@127.0.0.1:1/none";
    await reply();
    expect(sent).toMatchObject([{ id: 7, error: { message: MCP_SESSION_LABELS_UNSAVED_MESSAGE } }]);

    await resetStatePostgresPoolForTests();
    process.env.CLAWQL_STATE_DATABASE_URL = goodUrl;
    await reply();
    expect(sent[1]).toEqual(result);
    expect(await sessions.lookup("sid-1", claims)).toEqual({
      status: "owner",
      labels: ["source:untrusted"],
    });
  });

  it("forgets a session after the idle limit", async () => {
    const claims = { orgId: ORG, sub: "user-ayse" };
    const sessions = new McpSharedSessions(200, process.env);
    await sessions.open("sid-2", claims);
    expect((await sessions.lookup("sid-2", claims)).status).toBe("owner");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await sessions.lookup("sid-2", claims)).status).toBe("unknown");
  });
});
