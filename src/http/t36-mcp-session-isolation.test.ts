/**
 * T36 — Streamable HTTP MCP session ownership.
 *
 * A session belongs to the company plus the user or API key that opened it. Nobody
 * else may send into it (POST), attach to its stream (GET), or close it (DELETE).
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
import { createIssuedApiKeyStore, mintAgentChatTurnTokenEffect } from "clawql-auth";
import { createOrg } from "clawql-payments";

import { resetClawqlApiForTests } from "../composition/clawql-api-adapters.js";
import { resetClawqlGatewayAuthForTests } from "../composition/gateway-auth.js";
import { resetSchemaFieldCache } from "../mcp/tools.js";
import { createMcpHttpApp } from "../server-http.js";
import { createMcpSessionOwners, mcpSessionOwnerKey } from "./mcp-session-owner.js";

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

describe("T36 — MCP Streamable HTTP session ownership", { timeout: 60_000 }, () => {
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
  ] as const;
  const cleanups: Array<() => Promise<void>> = [];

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

  async function streamStatus(url: string, caller: Caller, sessionId: string): Promise<number> {
    const abort = new AbortController();
    const res = await fetch(url, {
      headers: { accept: "text/event-stream", ...caller, "mcp-session-id": sessionId },
      signal: abort.signal,
    });
    abort.abort();
    return res.status;
  }

  const closeStatus = async (url: string, caller: Caller, sessionId: string): Promise<number> =>
    (await fetch(url, { method: "DELETE", headers: { ...caller, "mcp-session-id": sessionId } }))
      .status;

  async function expectOnlyOwner(input: {
    readonly url: string;
    readonly owner: Caller;
    readonly intruder: Caller;
  }): Promise<void> {
    const { url, owner, intruder } = input;
    const sessionId = await openSession(url, owner);
    // The intruder is a valid caller in their own right.
    await openSession(url, intruder);

    expect((await rpc(url, intruder, "tools/list", {}, sessionId)).status).toBe(403);
    expect(await streamStatus(url, intruder, sessionId)).toBe(403);
    expect(await closeStatus(url, intruder, sessionId)).toBe(403);

    expect((await rpc(url, owner, "tools/list", {}, sessionId)).status).toBe(200);
    expect(await streamStatus(url, owner, sessionId)).toBe(200);
    expect(await closeStatus(url, owner, sessionId)).toBe(200);
  }

  async function turnToken(orgId: string, actorSub: string): Promise<string> {
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId,
        sessionId: `acs_${orgId}_${actorSub}`,
        actorSub,
        env: process.env,
      })
    );
    return minted.accessToken;
  }

  async function useHostedApiKeys(orgId: string): Promise<{
    readonly issue: (subjectId: string) => Promise<string>;
  }> {
    const home = await mkdtemp(join(tmpdir(), "clawql-t36-keys-"));
    cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CREDITS_ENABLED = "1";
    delete process.env.CLAWQL_MCP_OAUTH_ENABLED;
    delete process.env.CLAWQL_MCP_OAUTH_SIGNING_SECRET;
    await createOrg({
      orgId,
      billingAdminTenantId: "t36-admin",
      billingAdminEmail: "t36-admin@example.test",
      planId: "internal",
    });
    await mkdir(join(home, "orgs", orgId, "Auth"), { recursive: true });
    const store = createIssuedApiKeyStore({
      path: join(home, "orgs", orgId, "Auth", "api-keys.json"),
    });
    return {
      issue: async (subjectId) =>
        (
          await Effect.runPromise(
            store.issue({
              subjectId,
              orgId,
              role: "operator",
              scope: ["execute", "search", "memory"],
            })
          )
        ).secret,
    };
  }

  it("refuses another company, even with forged org headers", async () => {
    const url = await startGateway();
    await expectOnlyOwner({
      url,
      owner: bearer(await turnToken("org_t36_alpha", "user-alpha")),
      intruder: bearer(await turnToken("org_t36_beta", "user-beta")),
    });
    const owner = bearer(await turnToken("org_t36_alpha", "user-alpha"));
    const sessionId = await openSession(url, owner);
    const forged = await rpc(
      url,
      {
        ...bearer(await turnToken("org_t36_beta", "user-beta")),
        "x-clawql-org-id": "org_t36_alpha",
        "x-clawql-tenant-id": "org_t36_alpha",
      },
      "tools/list",
      {},
      sessionId
    );
    expect(forged.status).toBe(403);
  });

  it("refuses another member of the same company, and accepts the owner's next token", async () => {
    const url = await startGateway();
    await expectOnlyOwner({
      url,
      owner: bearer(await turnToken("org_t36_alpha", "user-ayse")),
      intruder: bearer(await turnToken("org_t36_alpha", "user-ben")),
    });
    const sessionId = await openSession(url, bearer(await turnToken("org_t36_alpha", "user-ayse")));
    const renewed = bearer(await turnToken("org_t36_alpha", "user-ayse"));
    expect((await rpc(url, renewed, "tools/list", {}, sessionId)).status).toBe(200);
  });

  it("refuses a second API key in hosted mode, whether it is a colleague's or the same person's", async () => {
    const keysFor = await useHostedApiKeys("org_t36_keys");
    const first = await keysFor.issue("user-ayse");
    const samePerson = await keysFor.issue("user-ayse");
    const colleague = await keysFor.issue("user-ben");
    const url = await startGateway();
    await expectOnlyOwner({ url, owner: bearer(first), intruder: bearer(samePerson) });
    await expectOnlyOwner({ url, owner: bearer(first), intruder: bearer(colleague) });
  });

  it("does not open a session in hosted mode for a key with no company", async () => {
    await useHostedApiKeys("org_t36_keys");
    process.env.CLAWQL_API_KEY = "deployment-root-key";
    const url = await startGateway();
    const res = await initialize(url, bearer("deployment-root-key"));
    expect([402, 403]).toContain(res.status);
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("keeps self-hosted sessions working without sign-in and with one shared API key", async () => {
    delete process.env.CLAWQL_MCP_OAUTH_ENABLED;
    delete process.env.CLAWQL_MCP_OAUTH_SIGNING_SECRET;
    for (const [mode, caller] of [
      ["noAuth", {}],
      ["apiKey", bearer("self-hosted-key")],
    ] as const) {
      process.env.CLAWQL_AUTH_MODE = mode;
      if (mode === "apiKey") process.env.CLAWQL_API_KEY = "self-hosted-key";
      const url = await startGateway();
      const sessionId = await openSession(url, caller);
      expect((await rpc(url, caller, "tools/list", {}, sessionId)).status).toBe(200);
      expect(await streamStatus(url, caller, sessionId)).toBe(200);
      expect(await closeStatus(url, caller, sessionId)).toBe(200);
    }
  });
});

describe("T36 — MCP session owner rules", () => {
  const hosted = { CLAWQL_MANAGED_MULTI_TENANT: "1" };
  const member = { orgId: "org-a", sub: "user-1" };

  it("refuses a session with no recorded owner in hosted mode only", () => {
    expect(createMcpSessionOwners(hosted).allows("unrecorded", member)).toBe(false);
    expect(createMcpSessionOwners({}).allows("unrecorded", member)).toBe(true);
  });

  it("needs a company and a person or key in hosted mode", () => {
    const owners = createMcpSessionOwners(hosted);
    expect(owners.canOpen(member)).toBe(true);
    expect(owners.canOpen({ sub: "api-key" })).toBe(false);
    expect(owners.canOpen({ orgId: "org-a" })).toBe(false);
    expect(owners.canOpen(undefined)).toBe(false);
    // A deployment bound to one company may use its own root key.
    expect(
      createMcpSessionOwners({ CLAWQL_MANAGED_ORG_ID: "org-a" }).canOpen({ sub: "api-key" })
    ).toBe(true);
  });

  it("does not confuse a user id with a key id, or run neighbouring values together", () => {
    const key = (claims: Parameters<typeof mcpSessionOwnerKey>[0]) =>
      mcpSessionOwnerKey(claims, {});
    expect(key({ orgId: "o", sub: "x" })).not.toBe(key({ orgId: "o", virtualKeyId: "x" }));
    expect(key({ orgId: "o", sub: "x" })).not.toBe(key({ orgId: "ox", sub: "x" }));
    expect(key({ orgId: "o", virtualKeyId: "client", sub: "u1" })).not.toBe(
      key({ orgId: "o", virtualKeyId: "client", sub: "u2" })
    );
  });

  it("forgets a closed session", () => {
    const owners = createMcpSessionOwners(hosted);
    owners.record("s", member);
    expect(owners.allows("s", member)).toBe(true);
    owners.forget("s");
    expect(owners.allows("s", member)).toBe(false);
  });
});
