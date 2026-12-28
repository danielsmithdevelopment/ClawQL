/**
 * Per-session Agent Chat metering. Records turns and optional token counts.
 * Does not invent dollar amounts — spend still comes from WORM / inference.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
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

function parseUsageFile(parsed: Record<string, unknown> | null): AgentChatUsageFile {
  if (!parsed) return EMPTY;
  const raw = parsed as Partial<AgentChatUsageFile>;
  return { sessions: Array.isArray(raw.sessions) ? raw.sessions : [] };
}

export async function readAgentChatUsage(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentChatUsageFile> {
  try {
    const parsed = await readJsonObjectFile(await usagePath(orgId, env), env);
    return parseUsageFile(parsed);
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
  let recorded!: AgentChatUsageRow;
  await updateJsonObject(
    path,
    (parsed) => {
      const current = parseUsageFile(parsed);
      const existing = current.sessions.find((row) => row.sessionId === input.sessionId);
      const next: AgentChatUsageRow = {
        sessionId: input.sessionId,
        turns: (existing?.turns ?? 0) + 1,
        promptTokens: (existing?.promptTokens ?? 0) + Math.max(0, input.promptTokens ?? 0),
        completionTokens:
          (existing?.completionTokens ?? 0) + Math.max(0, input.completionTokens ?? 0),
        updatedAt: new Date().toISOString(),
      };
      recorded = next;
      const sessions = [
        ...current.sessions.filter((row) => row.sessionId !== input.sessionId),
        next,
      ];
      return { sessions };
    },
    env
  );
  return recorded;
}
