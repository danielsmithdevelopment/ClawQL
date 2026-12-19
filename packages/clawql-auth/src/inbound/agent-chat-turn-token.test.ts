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
