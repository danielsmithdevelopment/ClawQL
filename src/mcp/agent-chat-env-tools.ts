/**
 * MCP gateway tools for Agent Chat environment operations.
 * Bound to the parent turn token. Calls the console env API so NativeToolGate,
 * labels, and WORM wrap still apply on the gateway.
 */
import { Effect } from "effect";
import { mintAgentChatTurnTokenEffect } from "clawql-auth";
import { z } from "zod";

import { getAgentChatTurnContext } from "./agent-chat-turn-context.js";
import { getMcpRequestContext } from "./mcp-request-context.js";

export const AGENT_CHAT_ENV_TOOL_NAMES = [
  "agent_chat_list_threads",
  "agent_chat_start_child",
  "agent_chat_prompt_child",
  "agent_chat_wait_child",
] as const;

export const agentChatListThreadsZodShape = {};

export const agentChatStartChildZodShape = {
  parentSessionId: z
    .string()
    .optional()
    .describe("Must match the bound parent turn session when set."),
  repository: z
    .string()
    .optional()
    .describe("Refused when it names a repository other than the parent binding."),
  repositoryId: z.string().optional(),
};

export const agentChatPromptChildZodShape = {
  childSessionId: z.string().describe("Child thread started from this parent turn."),
  prompt: z.string().describe("Prompt to send to the child coding agent."),
  repository: z
    .string()
    .optional()
    .describe("Refused when it names a repository other than the child binding."),
  repositoryId: z.string().optional(),
};

export const agentChatWaitChildZodShape = {
  childSessionId: z.string().describe("Child thread started from this parent turn."),
  timeoutMs: z.number().int().positive().optional(),
};

function jsonResult(body: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(body) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

function consoleBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.CLAWQL_AGENT_CHAT_CONSOLE_URL?.trim() ||
    env.CLAWQL_MANAGED_CONSOLE_URL?.trim() ||
    ""
  ).replace(/\/$/, "");
}

function boundTurn():
  { ok: true; orgId: string; sessionId: string; actor: string } | { ok: false; reason: string } {
  const turn = getAgentChatTurnContext();
  const mcp = getMcpRequestContext();
  if (turn?.tokenUse?.trim() !== "agent-chat-turn") {
    return {
      ok: false,
      reason: "Agent Chat environment tools require a per-turn token bound to org and session.",
    };
  }
  const orgId = turn.orgId?.trim() || mcp?.tenantId?.trim() || "";
  const sessionId = turn.sessionId?.trim() || mcp?.sessionId?.trim() || "";
  if (!orgId || !sessionId) {
    return { ok: false, reason: "Turn token is missing org or session binding." };
  }
  return {
    ok: true,
    orgId,
    sessionId,
    actor: turn.sub?.trim() || mcp?.sub?.trim() || `agent-chat:${sessionId}`,
  };
}

async function callConsoleEnv(
  operation: string,
  args: Record<string, unknown>
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const bound = boundTurn();
  if (!bound.ok) {
    return jsonResult({ ok: false, error: bound.reason }, true);
  }
  const base = consoleBaseUrl();
  if (!base) {
    return jsonResult(
      {
        ok: false,
        error:
          "Set CLAWQL_AGENT_CHAT_CONSOLE_URL so Agent Chat environment tools can reach the console journal.",
      },
      true
    );
  }
  const minted = await Effect.runPromise(
    mintAgentChatTurnTokenEffect({
      orgId: bound.orgId,
      sessionId: bound.sessionId,
      actorSub: bound.actor,
    }).pipe(
      Effect.map((row) => ({ ok: true as const, token: row.accessToken })),
      Effect.catch((err) =>
        Effect.succeed({
          ok: false as const,
          reason:
            err && typeof err === "object" && "reason" in err
              ? String((err as { reason?: unknown }).reason ?? "mint_failed")
              : "mint_failed",
        })
      )
    )
  );
  if (!minted.ok) {
    return jsonResult(
      { ok: false, error: `Could not mint a console turn token (${minted.reason}).` },
      true
    );
  }
  const response = await fetch(`${base}/api/managed/agent-chat/env`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${minted.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ operation, ...args }),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = { ok: false, error: text.slice(0, 500) };
  }
  if (!response.ok) {
    const error =
      parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as { error?: unknown }).error ?? response.status)
        : `console env API ${response.status}`;
    return jsonResult({ ok: false, error }, true);
  }
  const body =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ok: true, ...(parsed as Record<string, unknown>) }
      : { ok: true, result: parsed };
  return jsonResult(body);
}

export async function handleAgentChatListThreadsToolInput(): Promise<{
  content: { type: "text"; text: string }[];
  isError?: boolean;
}> {
  return callConsoleEnv("list", {});
}

export async function handleAgentChatStartChildToolInput(args: unknown): Promise<{
  content: { type: "text"; text: string }[];
  isError?: boolean;
}> {
  const row = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  return callConsoleEnv("start_child", {
    parentSessionId: typeof row.parentSessionId === "string" ? row.parentSessionId : undefined,
    repository: typeof row.repository === "string" ? row.repository : undefined,
    repositoryId: typeof row.repositoryId === "string" ? row.repositoryId : undefined,
  });
}

export async function handleAgentChatPromptChildToolInput(args: unknown): Promise<{
  content: { type: "text"; text: string }[];
  isError?: boolean;
}> {
  const row = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  return callConsoleEnv("prompt_child", {
    childSessionId: typeof row.childSessionId === "string" ? row.childSessionId : "",
    prompt: typeof row.prompt === "string" ? row.prompt : "",
    repository: typeof row.repository === "string" ? row.repository : undefined,
    repositoryId: typeof row.repositoryId === "string" ? row.repositoryId : undefined,
  });
}

export async function handleAgentChatWaitChildToolInput(args: unknown): Promise<{
  content: { type: "text"; text: string }[];
  isError?: boolean;
}> {
  const row = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  return callConsoleEnv("wait_child", {
    childSessionId: typeof row.childSessionId === "string" ? row.childSessionId : "",
    timeoutMs: typeof row.timeoutMs === "number" ? row.timeoutMs : undefined,
  });
}
