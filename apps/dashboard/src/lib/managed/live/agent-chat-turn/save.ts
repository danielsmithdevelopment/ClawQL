/**
 * Agent Chat journal save, audit, usage, and turn checkpoints.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { Effect } from "effect";

import { persistAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { persistAgentChatTipSnapshotEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import {
  anchorGitCheckpointRef,
  GIT_DIFF_MAX_CHANGES,
} from "@/lib/managed/live/agent-chat-git-checkpoint";
import {
  serializeWorkspaceSnapshot,
  WORKSPACE_DIFF_MAX_CHANGES,
  type WorkspaceSnapshot,
} from "@/lib/managed/live/agent-chat-workspace";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import { notifyAgentChatTurnCompleteEffect } from "@/lib/managed/live/agent-chat-push";
import { recordAgentChatUsage } from "@/lib/managed/live/agent-chat-usage";
import {
  appendAgentChatActivity,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatChange,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

export async function recordAgentChatUsageOrNote(input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<AgentChatSession> {
  try {
    await recordAgentChatUsage({
      orgId: input.orgId,
      sessionId: input.session.id,
      env: input.env,
    });
    return input.session;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const noted = {
      ...appendAgentChatActivity(
        input.session,
        "status",
        "Usage not recorded",
        `Agent Chat usage was not recorded: ${reason}`
      ),
      updatedAt: new Date().toISOString(),
    };
    return saveSession(input.orgId, input.env ?? process.env, noted);
  }
}

export async function saveSession(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv,
  session: AgentChatSession,
  replaceQueue = false
): Promise<AgentChatSession> {
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === session.id);
        const seen = new Set((current?.messages ?? []).map((message) => message.id));
        const messages = [
          ...(current?.messages ?? []),
          ...session.messages.filter((message) => !seen.has(message.id)),
        ];
        const queued =
          !replaceQueue && (session.queued?.length ?? 0) === 0 && (current?.queued?.length ?? 0) > 0
            ? (current?.queued ?? [])
            : (session.queued ?? []);
        const activity =
          (session.activity?.length ?? 0) >= (current?.activity?.length ?? 0)
            ? (session.activity ?? current?.activity ?? [])
            : (current?.activity ?? []);
        const changes =
          (session.changes?.length ?? 0) >= (current?.changes?.length ?? 0)
            ? (session.changes ?? current?.changes ?? [])
            : (current?.changes ?? []);
        const next = current ? { ...session, messages, queued, activity, changes } : session;
        return {
          sessions: replaceAgentChatSession(sessions, next),
          result: next,
        };
      },
    })
  );
}

export async function audit(
  orgId: string,
  actor: string,
  action: string,
  outcome: string,
  tone: "ok" | "warn" | "danger",
  env?: NodeJS.ProcessEnv
): Promise<string | null> {
  try {
    const row = await Effect.runPromise(
      appendManagedAuditChainEntryEffect({
        entry: {
          id: `aud_${randomBytes(8).toString("hex")}`,
          orgId,
          time: clockTime(),
          actor,
          action,
          outcome,
          tone,
        },
        env,
      })
    );
    return row.id.trim() ? row.id : null;
  } catch {
    return null;
  }
}

export function notifyTurnCompleteIfEnabled(input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  if (input.session.status !== "idle" && input.session.status !== "done") return;
  void Effect.runPromise(
    notifyAgentChatTurnCompleteEffect({
      orgId: input.orgId,
      sessionId: input.session.id,
      env: input.env,
    })
  ).catch(() => undefined);
}

/**
 * Persist a per-turn checkpoint (Track C1) and hang its id off the session tip
 * and a work-log row so the Changes pane can show that turn's diff later.
 */
export function attachTurnCheckpointEffect(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly changes: readonly AgentChatChange[];
  readonly changesTruncated?: boolean;
  readonly beforeSnapshot?: WorkspaceSnapshot;
  readonly beforeGitRef?: string | null;
  readonly beforeUntrackedPaths?: readonly string[] | null;
  readonly beforeFilesTruncated?: boolean;
  readonly afterSnapshot?: WorkspaceSnapshot;
  /** Session workspace root — required to anchor beforeGitRef against gc. */
  readonly workspace?: string | null;
  readonly diffSource?: "git" | "walk";
  readonly diffFallbackNote?: string | null;
}): Effect.Effect<AgentChatSession, Error> {
  return Effect.gen(function* () {
    const lastMessage = input.session.messages[input.session.messages.length - 1] ?? null;
    const checkpoint = yield* persistAgentChatCheckpointEffect({
      orgId: input.orgId,
      env: input.env,
      sessionId: input.session.id,
      messageId: lastMessage?.id ?? null,
      changes: input.changes,
      changesTruncated: input.changesTruncated === true,
      beforeFiles: input.beforeSnapshot ? serializeWorkspaceSnapshot(input.beforeSnapshot) : null,
      beforeGitRef: input.beforeGitRef ?? null,
      beforeUntrackedPaths: input.beforeUntrackedPaths ?? null,
      beforeFilesTruncated: input.beforeFilesTruncated === true,
    });
    // Make stash-create objects reachable so gc --auto cannot prune them.
    if (input.beforeGitRef && input.workspace) {
      yield* Effect.tryPromise({
        try: () =>
          anchorGitCheckpointRef(input.workspace!, checkpoint.id, input.beforeGitRef!, input.env),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.ignore);
    }
    if (input.afterSnapshot) {
      yield* persistAgentChatTipSnapshotEffect({
        orgId: input.orgId,
        env: input.env,
        sessionId: input.session.id,
        snapshot: input.afterSnapshot,
      });
    }
    const withTip: AgentChatSession = {
      ...input.session,
      changes: [...input.changes],
      checkpointRef: checkpoint.id,
      updatedAt: new Date().toISOString(),
    };
    const changeCap =
      input.diffSource === "git" ? GIT_DIFF_MAX_CHANGES : WORKSPACE_DIFF_MAX_CHANGES;
    const truncatedNote = input.changesTruncated
      ? ` Change list hit the ${changeCap}-change cap and is incomplete.`
      : "";
    const fallbackNote = input.diffFallbackNote ? ` ${input.diffFallbackNote}` : "";
    const wormEntryId = input.orgId
      ? yield* Effect.promise(() =>
          audit(
            input.orgId!,
            "agent-chat",
            "agent_chat.checkpoint",
            `${checkpoint.id} session=${input.session.id}`,
            "ok",
            input.env
          )
        )
      : null;
    return appendAgentChatActivity(
      withTip,
      "status",
      "Turn checkpoint",
      input.changes.length === 0
        ? `No file changes this turn.${truncatedNote}${fallbackNote}`
        : `${input.changes.length} file change${input.changes.length === 1 ? "" : "s"} this turn.${truncatedNote}${fallbackNote}`,
      { checkpointRef: checkpoint.id, wormEntryId }
    );
  });
}

export function agentWorkspaceHint(home: string, sessionId: string): string {
  return join(home, "Dashboard", "agent-workspaces", sessionId);
}
