import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  AGENT_CHAT_RUNNER_TOKEN_USE,
  mintAgentChatRunnerTokenEffect,
  validateAgentChatRunnerTokenEffect,
} from "./agent-chat-runner-token.js";
import { validateAgentChatTurnTokenEffect } from "./agent-chat-turn-token.js";

const SECRET = "test-mcp-oauth-signing-secret-32b!!";

describe("agent-chat runner token", () => {
  it("mints an org+session credential that a turn-token validator rejects", async () => {
    const env = { CLAWQL_MCP_OAUTH_SIGNING_SECRET: SECRET } as NodeJS.ProcessEnv;
    const minted = await Effect.runPromise(
      mintAgentChatRunnerTokenEffect({
        orgId: "org_a",
        sessionId: "acs_runner1",
        env,
      })
    );
    expect(minted.claims.tokenUse).toBe(AGENT_CHAT_RUNNER_TOKEN_USE);
    const claims = await Effect.runPromise(
      validateAgentChatRunnerTokenEffect({ bearerToken: minted.accessToken, env })
    );
    expect(claims.orgId).toBe("org_a");
    expect(claims.sessionId).toBe("acs_runner1");
    await expect(
      Effect.runPromise(validateAgentChatTurnTokenEffect({ bearerToken: minted.accessToken, env }))
    ).rejects.toBeTruthy();
  });
});
