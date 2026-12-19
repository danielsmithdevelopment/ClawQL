/**
 * Per-session Agent Chat metering. Records turns and optional token counts.
 * Does not invent dollar amounts — spend still comes from WORM / inference.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type AgentChatUsageRow = {
  readonly sessionId: string;
  readonly turns: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly updatedAt: string;
};

export type AgentChatUsageFile = {
  readonly sessions: readonly AgentChatUsageRow[];
};

const EMPTY: AgentChatUsageFile = { sessions: [] };

async function usagePath(orgId: string, env: NodeJS.ProcessEnv): Promise<string> {
  return Effect.runPromise(
    resolveManagedStorePathEffect({
      orgId,
      env,
      segments: ["Dashboard", "agent-chat-usage.json"],
    }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)))
  );
}

export async function readAgentChatUsage(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentChatUsageFile> {
  try {
    const raw = JSON.parse(
      await readFile(await usagePath(orgId, env), "utf8")
    ) as AgentChatUsageFile;
    return { sessions: Array.isArray(raw.sessions) ? raw.sessions : [] };
  } catch {
    return EMPTY;
  }
}

export async function recordAgentChatUsage(input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatUsageRow> {
  const env = input.env ?? process.env;
  const path = await usagePath(input.orgId, env);
  const current = await readAgentChatUsage(input.orgId, env);
  const existing = current.sessions.find((row) => row.sessionId === input.sessionId);
  const next: AgentChatUsageRow = {
    sessionId: input.sessionId,
    turns: (existing?.turns ?? 0) + 1,
    promptTokens: (existing?.promptTokens ?? 0) + Math.max(0, input.promptTokens ?? 0),
    completionTokens: (existing?.completionTokens ?? 0) + Math.max(0, input.completionTokens ?? 0),
    updatedAt: new Date().toISOString(),
  };
  const sessions = [...current.sessions.filter((row) => row.sessionId !== input.sessionId), next];
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ sessions }, null, 2)}\n`, "utf8");
  return next;
}
