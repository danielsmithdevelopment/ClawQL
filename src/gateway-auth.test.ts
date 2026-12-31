import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { bootProcessWormFromEnvEffect, resetProcessWormForTests } from "clawql-audit";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGatewayAuthConfig,
  composeGatewayBearerValidators,
  getClawqlGatewayAuth,
  resetClawqlGatewayAuthForTests,
} from "./composition/gateway-auth.js";
import { mintAgentChatTurnTokenEffect, resolveAtrClaimsFromHeadersEffect } from "clawql-auth";

describe("gateway-auth WORM sink", () => {
  afterEach(async () => {
    resetClawqlGatewayAuthForTests();
    await Effect.runPromise(resetProcessWormForTests());
    delete process.env.CLAWQL_WORM_ENABLED;
    delete process.env.CLAWQL_WORM_LOCAL;
    delete process.env.CLAWQL_WORM_REMOTE;
    delete process.env.CLAWQL_WORM_RECONCILE_MS;
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    delete process.env.CLAWQL_AUTH_MODE;
  });

  it("copies key changes to WORM, which is on by default, but not every use of a key", async () => {
    delete process.env.CLAWQL_WORM_ENABLED;
    process.env.CLAWQL_WORM_LOCAL = "memory";
    process.env.CLAWQL_WORM_REMOTE = "memory";
    process.env.CLAWQL_WORM_RECONCILE_MS = "0";
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    const dir = mkdtempSync(join(tmpdir(), "clawql-auth-worm-"));
    process.env.CLAWQL_AUTH_API_KEY_STORE_PATH = join(dir, "api-keys.json");

    await Effect.runPromise(bootProcessWormFromEnvEffect());

    const auth = getClawqlGatewayAuth();
    expect(auth.apiKeys).toBeDefined();
    expect(buildGatewayAuthConfig().mode).toBe("apiKey");

    const { secret } = await Effect.runPromise(
      auth.apiKeys!.issue({
        subjectId: "alice@test",
        role: "operator",
        scope: ["search"],
        label: "test",
      })
    );

    const svc = await Effect.runPromise(bootProcessWormFromEnvEffect());
    const issued = await Effect.runPromise(svc!.query({ type: "API_KEY_ISSUED" }));
    expect(issued.length).toBeGreaterThanOrEqual(1);

    const validated = await Effect.runPromise(auth.apiKeys!.validate(secret));
    expect(validated.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 20));

    expect((await Effect.runPromise(auth.apiKeys!.validate(`${secret.slice(0, -4)}zzzz`))).ok).toBe(
      false
    );
    await new Promise((r) => setTimeout(r, 20));
    for (const type of ["API_KEY_USED", "API_KEY_INVALID"]) {
      expect(await Effect.runPromise(svc!.query({ type }))).toEqual([]);
    }
  });

  it("accepts console-issued keys stored under orgs/<orgId>/Auth", async () => {
    process.env.CLAWQL_WORM_ENABLED = "1";
    process.env.CLAWQL_WORM_LOCAL = "memory";
    process.env.CLAWQL_WORM_REMOTE = "memory";
    process.env.CLAWQL_AUTH_MODE = "apiKey";
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    delete process.env.CLAWQL_AUTH_API_KEY_STORE_PATH;
    const home = mkdtempSync(join(tmpdir(), "clawql-mt-keys-"));
    process.env.CLAWQL_HOME = home;
    const { mkdirSync } = await import("node:fs");
    const { createIssuedApiKeyStore } = await import("clawql-auth");
    const orgDir = join(home, "orgs", "org-a", "Auth");
    mkdirSync(orgDir, { recursive: true });
    const store = createIssuedApiKeyStore({ path: join(orgDir, "api-keys.json") });
    const { secret } = await Effect.runPromise(
      store.issue({
        subjectId: "user_ana",
        role: "operator",
        scope: ["execute", "search", "memory"],
        orgId: "org-a",
        label: "staging",
      })
    );
    const auth = getClawqlGatewayAuth();
    const claims = await auth.resolveClaims({ authorization: `Bearer ${secret}` });
    expect(claims.ok).toBe(true);
    if (claims.ok) expect(claims.claims.tenantId).toBe("org-a");
    delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
    delete process.env.CLAWQL_HOME;
  });
});

describe("composeGatewayBearerValidators (agent-chat turn)", () => {
  const SECRET = "test-mcp-oauth-signing-secret-32b!!";

  afterEach(() => {
    resetClawqlGatewayAuthForTests();
    delete process.env.CLAWQL_MCP_OAUTH_SIGNING_SECRET;
    delete process.env.CLAWQL_MCP_OAUTH_ISSUER;
    delete process.env.CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER;
    delete process.env.CLAWQL_AUTH_MODE;
    delete process.env.CLAWQL_API_KEY;
  });

  it("accepts a minted per-turn org+session Bearer", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER: "clawql:agent-chat-turn-test",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_live",
        sessionId: "acs_compose1",
        actorSub: "dana@example.test",
        env,
      })
    );
    const composed = composeGatewayBearerValidators(env);
    expect(composed).toBeDefined();
    const claims = await Effect.runPromise(composed!(minted.accessToken));
    expect(claims.orgId).toBe("org_live");
    expect(claims.sessionId).toBe("acs_compose1");
    expect(claims.tokenUse).toBe("agent-chat-turn");
  });

  it("buildGatewayAuthConfig resolves turn tokens via resolveAtrClaimsFromHeadersEffect", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER: "clawql:agent-chat-turn-test",
      CLAWQL_AUTH_MODE: "apiKey",
      CLAWQL_API_KEY: "static-key-not-used-for-jwt",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_live",
        sessionId: "acs_headers1",
        actorSub: "dana@example.test",
        env,
      })
    );
    const config = buildGatewayAuthConfig(env);
    expect(config.mcpOAuthValidator).toBeDefined();
    const claims = await Effect.runPromise(
      resolveAtrClaimsFromHeadersEffect({ authorization: `Bearer ${minted.accessToken}` }, config)
    );
    expect(claims.orgId).toBe("org_live");
    expect(claims.sessionId).toBe("acs_headers1");
    expect(claims.tokenUse).toBe("agent-chat-turn");
  });

  it("falls through to MCP OAuth when the bearer is not a turn token", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER: "clawql:agent-chat-turn-test",
    } as NodeJS.ProcessEnv;
    let oauthHit = false;
    const composed = composeGatewayBearerValidators(env, () => {
      oauthHit = true;
      return Effect.succeed({
        sub: "oauth-user",
        role: "operator",
        scope: ["execute"],
        orgId: "org_oauth",
      });
    });
    const claims = await Effect.runPromise(composed!("not-a-jwt"));
    expect(oauthHit).toBe(true);
    expect(claims.orgId).toBe("org_oauth");
  });

  it("does not fall through when an agent-chat turn JWT is missing org binding", async () => {
    const { SignJWT } = await import("jose");
    const { loadMcpOAuthSigningFromEnvEffect } = await import("clawql-auth");
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER: "clawql:agent-chat-turn-test",
    } as NodeJS.ProcessEnv;
    const signing = await Effect.runPromise(loadMcpOAuthSigningFromEnvEffect(env));
    const bad = await new SignJWT({
      atr: {
        sub: "agent",
        role: "operator",
        scope: ["execute"],
        sessionId: "acs_no_org",
        tokenUse: "agent-chat-turn",
      },
      token_use: "agent-chat-turn",
    })
      .setProtectedHeader({ alg: signing.algorithm })
      .setSubject("agent")
      .setIssuer("clawql:agent-chat-turn-test")
      .setIssuedAt(Math.floor(Date.now() / 1000))
      .setExpirationTime(Math.floor(Date.now() / 1000) + 600)
      .sign(signing.signKey);

    let oauthHit = false;
    const composed = composeGatewayBearerValidators(env, () => {
      oauthHit = true;
      return Effect.succeed({
        sub: "oauth-user",
        role: "operator",
        scope: ["execute"],
      });
    });
    const exit = await Effect.runPromiseExit(composed!(bad));
    expect(exit._tag).toBe("Failure");
    expect(oauthHit).toBe(false);
  });

  it("refuses an expired turn token even if compose falls through to OAuth (ACG-04)", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_ISSUER: "clawql:agent-chat-turn-test",
      CLAWQL_AGENT_CHAT_TURN_TOKEN_TTL_SECONDS: "60",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_live",
        sessionId: "acs_expired",
        env,
        nowMs: Date.now() - 120_000,
      })
    );
    let oauthHit = false;
    const composed = composeGatewayBearerValidators(env, () => {
      oauthHit = true;
      return Effect.fail(new Error("oauth also refuses expired bearer"));
    });
    const exit = await Effect.runPromiseExit(composed!(minted.accessToken));
    expect(exit._tag).toBe("Failure");
    expect(oauthHit).toBe(true);
  });
});
