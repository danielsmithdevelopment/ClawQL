/**
 * Agent-facing CLI for Agent Chat environment operations.
 * Same bind rules as the MCP tools: turn token, parent org/session/repository.
 */
import { Effect } from "effect";
import { validateAgentChatTurnTokenEffect } from "clawql-auth";

export async function runAgentChatEnvCli(input: {
  readonly operation: string;
  readonly token?: string;
  readonly consoleUrl?: string;
  readonly childSessionId?: string;
  readonly prompt?: string;
  readonly timeoutMs?: number;
  readonly repository?: string;
}): Promise<number> {
  const token = (input.token ?? process.env.CLAWQL_AGENT_CHAT_TURN_TOKEN ?? "").trim();
  const consoleUrl = (
    input.consoleUrl ??
    process.env.CLAWQL_AGENT_CHAT_CONSOLE_URL ??
    process.env.CLAWQL_MANAGED_CONSOLE_URL ??
    ""
  )
    .trim()
    .replace(/\/$/, "");
  if (!token) {
    console.error("Set --token or CLAWQL_AGENT_CHAT_TURN_TOKEN to a parent turn bearer.");
    return 1;
  }
  if (!consoleUrl) {
    console.error("Set --console-url or CLAWQL_AGENT_CHAT_CONSOLE_URL.");
    return 1;
  }
  const claims = await Effect.runPromise(
    validateAgentChatTurnTokenEffect({ bearerToken: token }).pipe(
      Effect.map((row) => ({ ok: true as const, row })),
      Effect.catch(() => Effect.succeed({ ok: false as const }))
    )
  );
  if (!claims.ok) {
    console.error("Turn token refused.");
    return 1;
  }
  const response = await fetch(`${consoleUrl}/api/managed/agent-chat/env`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      operation: input.operation,
      childSessionId: input.childSessionId,
      prompt: input.prompt,
      timeoutMs: input.timeoutMs,
      repository: input.repository,
    }),
  });
  const text = await response.text();
  if (!response.ok) {
    console.error(text);
    return 1;
  }
  console.log(text);
  return 0;
}
