import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  AGENT_CHAT_TURN_TOKEN_USE,
  mintAgentChatTurnTokenEffect,
  validateAgentChatTurnTokenEffect,
} from "./agent-chat-turn-token.js";

const SECRET = "test-mcp-oauth-signing-secret-32b!!";

describe("agent-chat turn token", () => {
  it("mints a JWT with orgId + sessionId and validates round-trip", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_MCP_OAUTH_ISSUER: "clawql:test-issuer",
    } as NodeJS.ProcessEnv;

    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_a",
        sessionId: "acs_abc123",
        actorSub: "user_1",
        env,
      })
    );
    expect(minted.claims.orgId).toBe("org_a");
    expect(minted.claims.sessionId).toBe("acs_abc123");
    expect(minted.claims.tokenUse).toBe(AGENT_CHAT_TURN_TOKEN_USE);
    expect(minted.claims.tenantId).toBe("org_a");
    expect(minted.accessToken.split(".")).toHaveLength(3);

    const claims = await Effect.runPromise(
      validateAgentChatTurnTokenEffect({
        bearerToken: minted.accessToken,
        env,
      })
    );
    expect(claims.orgId).toBe("org_a");
    expect(claims.sessionId).toBe("acs_abc123");
    expect(claims.sub).toBe("user_1");
  });

  it("carries the agent provider on the turn token", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_MCP_OAUTH_ISSUER: "clawql:test-issuer",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_a",
        sessionId: "acs_abc123",
        actorSub: "user_1",
        aiProvider: "anthropic",
        env,
      })
    );
    expect(minted.claims.aiProvider).toBe("anthropic");
    const claims = await Effect.runPromise(
      validateAgentChatTurnTokenEffect({ bearerToken: minted.accessToken, env })
    );
    expect(claims.aiProvider).toBe("anthropic");
  });

  it("carries the thread owner on the turn token", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_MCP_OAUTH_ISSUER: "clawql:test-issuer",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_a",
        sessionId: "acs_abc123",
        actorSub: "user_1",
        ownerUserId: "thread-owner",
        env,
      })
    );
    expect(minted.claims.ownerUserId).toBe("thread-owner");
    const claims = await Effect.runPromise(
      validateAgentChatTurnTokenEffect({ bearerToken: minted.accessToken, env })
    );
    expect(claims.ownerUserId).toBe("thread-owner");
  });

  it("rejects tokens missing org or session binding", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
    } as NodeJS.ProcessEnv;
    await expect(
      Effect.runPromise(
        mintAgentChatTurnTokenEffect({
          orgId: "",
          sessionId: "acs_x",
          env,
        })
      )
    ).rejects.toThrow();
  });

  it("rejects a turn token after its TTL (ACG-04)", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_TTL_SECONDS: "60",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_a",
        sessionId: "acs_exp",
        env,
        nowMs: Date.now() - 120_000,
      })
    );
    const exit = await Effect.runPromiseExit(
      validateAgentChatTurnTokenEffect({
        bearerToken: minted.accessToken,
        env,
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag !== "Failure") return;
    const err = exit.cause;
    const reason =
      err && typeof err === "object" && "reason" in err
        ? String((err as { reason?: unknown }).reason ?? "")
        : String(err);
    expect(reason).toMatch(/exp|JWTExpired|claim timestamp|verify_failed/i);
  });

  it("binds orgId so an org A token is not an org B credential (ACG-05)", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_a",
        sessionId: "acs_bind",
        env,
      })
    );
    const claims = await Effect.runPromise(
      validateAgentChatTurnTokenEffect({
        bearerToken: minted.accessToken,
        env,
      })
    );
    expect(claims.orgId).toBe("org_a");
    expect(claims.orgId).not.toBe("org_b");
    expect(claims.tenantId).toBe("org_a");
  });

  it("clamps TTL to minutes (rejects day-long 'per-turn' requests)", async () => {
    const env = {
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET,
      CLAWQL_AGENT_CHAT_TURN_TOKEN_TTL_SECONDS: "86400",
    } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_a",
        sessionId: "acs_ttl",
        env,
      })
    );
    // Out-of-range falls back to the 900s default — never 86400.
    expect(minted.expiresIn).toBe(900);
  });
});
