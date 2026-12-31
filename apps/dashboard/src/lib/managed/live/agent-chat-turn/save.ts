/**
 * Agent Chat journal save, audit, usage, and turn checkpoints.
 */
import { randomBytes } from "node:crypto";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  destinationFromAiProvider,
  labelsFromNoteText,
  loadDocumentDataPolicyEffect,
  readJsonObjectFile,
  threadUsedLocalOnlyDocumentText,
  updateJsonObject,
  withWxFileLock,
} from "clawql-core";
import { Effect } from "effect";

import { persistAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { captureManagedServerError } from "@/lib/managed/error-capture";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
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
import {
  appendManagedAuditChainEntryEffect,
  isAuditActionName,
  type AuditActionName,
} from "@/lib/managed/live/audit-chain";
import { loadManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import { clockTime } from "@/lib/managed/live/impersonation";
import { notifyAgentChatTurnCompleteEffect } from "@/lib/managed/live/agent-chat-push";
import { recordAgentChatUsage } from "@/lib/managed/live/agent-chat-usage";
import {
  appendAgentChatActivity,
  mutateAgentChatJournalEffect,
  readAgentChatSessionRowEffect,
  replaceAgentChatSession,
  resolveAgentSessionJournalPathEffect,
  writeAgentChatSessionRowEffect,
  type AgentChatChange,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { shouldUsePostgresJsonState } from "clawql-core";

export async function recordAgentChatUsageOrNote(input: {
  readonly orgId: string;
  readonly session: AgentChatSession;
  readonly env?: NodeJS.ProcessEnv;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}): Promise<AgentChatSession> {
  try {
    await recordAgentChatUsage({
      orgId: input.orgId,
      sessionId: input.session.id,
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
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

/**
 * Add a follow-up message to the thread as it is now. Saving a copy read earlier
 * would drop an approval request or another message that arrived in between.
 */
export async function queueAgentChatPrompt(input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly prompt: string;
  readonly senderUserId?: string | null;
  readonly senderIsAdmin?: boolean;
}): Promise<AgentChatSession> {
  const at = new Date().toISOString();
  const item: AgentChatSession["queued"][number] = {
    id: `q_${Date.now().toString(16)}${randomBytes(3).toString("hex")}`,
    text: input.prompt,
    at,
    senderUserId: input.senderUserId?.trim() || null,
    ...(input.senderIsAdmin === true ? { senderIsAdmin: true } : {}),
  };
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === input.sessionId);
        if (!current) throw new Error("Session not found");
        const next = { ...current, queued: [...(current.queued ?? []), item], updatedAt: at };
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    })
  );
}

/**
 * `rebase` applies the change to the saved row at write time. Pass it when
 * another request may change the thread while this one is being prepared.
 */
export async function saveSession(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv,
  prepared: AgentChatSession,
  replaceQueue = false,
  runnerEventSeq?: number,
  rebase?: (current: AgentChatSession) => AgentChatSession
): Promise<AgentChatSession> {
  const policy = orgId?.trim()
    ? await Effect.runPromise(loadManagedDocumentDataPolicyEffect({ orgId, env }))
    : await Effect.runPromise(loadDocumentDataPolicyEffect({ env }));
  const { aiProviderForConsoleAgent } = await import("clawql-agents");
  const merge = (current: AgentChatSession | undefined): AgentChatSession | null => {
    if (runnerEventSeq != null && current && (current.runnerEventSeq ?? 0) >= runnerEventSeq) {
      return null;
    }
    const session = current && rebase ? rebase(current) : prepared;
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
      runnerEventSeq != null
        ? (session.changes ?? [])
        : (session.changes?.length ?? 0) >= (current?.changes?.length ?? 0)
          ? (session.changes ?? current?.changes ?? [])
          : (current?.changes ?? []);
    const merged = current ? { ...session, messages, queued, activity, changes } : session;
    const texts = [
      ...merged.messages.map((message) => message.text),
      ...(merged.activity ?? []).map((row) => `${row.title}\n${row.detail}`),
    ];
    const maybeDocument = texts.some(
      (text) => labelsFromNoteText(text).length > 0 || /Memory\/uploads\//i.test(text)
    );
    const cloudProvider =
      merged.providerId === "anthropic" ||
      merged.providerId === "openai" ||
      merged.providerId === "google" ||
      merged.providerId === "xai"
        ? merged.providerId
        : null;
    const provider =
      cloudProvider ??
      aiProviderForConsoleAgent({
        agentId: merged.providerId,
        localModel: merged.providerId === "local",
      });
    const destination = destinationFromAiProvider(provider === "unknown" ? null : provider);
    const usedLocalOnly =
      maybeDocument &&
      (threadUsedLocalOnlyDocumentText({ texts, policy, destination }) ||
        (destination.kind === "org-computer" && policy.documents !== "cloud_allowed"));
    const stillRunning = merged.status === "working" || merged.status === "waiting_approval";
    const incomingStop = merged.turnStopRequestedAt?.trim() || null;
    const currentStop = current?.turnStopRequestedAt?.trim() || null;
    return {
      ...merged,
      localOnly: merged.localOnly === true || current?.localOnly === true || usedLocalOnly,
      usedPrivateNote: merged.usedPrivateNote === true || current?.usedPrivateNote === true,
      keySource: merged.keySource === "org" || current?.keySource === "org" ? "org" : null,
      // A stale working save must not clear a stop another replica already recorded.
      turnStopRequestedAt: stillRunning ? incomingStop || currentStop : incomingStop,
      runnerEventSeq:
        runnerEventSeq ?? Math.max(current?.runnerEventSeq ?? 0, merged.runnerEventSeq ?? 0),
    };
  };

  const journalPath = await Effect.runPromise(resolveAgentSessionJournalPathEffect({ orgId, env }));
  if (shouldUsePostgresJsonState(journalPath, env)) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const current = await Effect.runPromise(
        readAgentChatSessionRowEffect({ id: prepared.id, orgId, env })
      );
      const next = merge(current ?? undefined);
      if (!next) return current!;
      try {
        await Effect.runPromise(
          writeAgentChatSessionRowEffect({
            orgId,
            env,
            before: current,
            next,
          })
        );
        return next;
      } catch (cause) {
        if (cause instanceof Error && cause.message === "agent-session conflict") continue;
        throw cause;
      }
    }
    throw new Error("agent session update conflicted too many times");
  }

  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId,
      env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === prepared.id);
        const next = merge(current);
        if (!next) return { sessions, result: current! };
        return {
          sessions: replaceAgentChatSession(sessions, next),
          result: next,
        };
      },
    })
  );
}

export const APPROVAL_AUDIT_FAILED =
  "We could not record this approval, so nothing was run. Try again.";

type MissedAuditRecord = {
  readonly id: string;
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly time: string;
};

const MISSED_AUDIT_SEGMENTS = ["Dashboard", "audit-missed.json"] as const;

/** Hung audit-store writes fail after this so stop/reject can queue a retry. */
export const AUDIT_CHAIN_APPEND_TIMEOUT = "10 seconds";

type AuditAttempt = {
  readonly id: string;
  readonly time: string;
};

const allocateAuditAttempt = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly id?: string;
  readonly time?: string;
}): AuditAttempt => {
  if (input.id?.trim()) {
    return { id: input.id.trim(), time: input.time ?? clockTime() };
  }
  return {
    id: `aud_${randomBytes(8).toString("hex")}`,
    time: input.time ?? clockTime(),
  };
};

async function missedAuditPath(orgId: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return Effect.runPromise(
    resolveManagedStorePathEffect({
      orgId,
      segments: MISSED_AUDIT_SEGMENTS,
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)))
  );
}

function asMissedRecords(raw: Record<string, unknown> | null): MissedAuditRecord[] {
  if (!raw || !Array.isArray(raw.records)) return [];
  const records: MissedAuditRecord[] = [];
  for (const item of raw.records) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || typeof row.orgId !== "string") continue;
    if (typeof row.actor !== "string" || !isAuditActionName(row.action)) continue;
    if (typeof row.outcome !== "string" || typeof row.time !== "string") continue;
    const tone =
      row.tone === "ok" || row.tone === "warn" || row.tone === "danger" ? row.tone : "warn";
    records.push({
      id: row.id,
      orgId: row.orgId,
      actor: row.actor,
      action: row.action,
      outcome: row.outcome,
      tone,
      time: row.time,
    });
  }
  return records;
}

const appendAuditChainEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly env?: NodeJS.ProcessEnv;
  readonly id: string;
  readonly time: string;
  readonly retry?: boolean;
  readonly timeoutMs?: number;
}): Effect.Effect<string, Error> =>
  appendManagedAuditChainEntryEffect({
    entry: {
      id: input.id,
      orgId: input.orgId,
      time: input.time,
      actor: input.actor,
      action: input.action,
      outcome: input.outcome,
      tone: input.tone,
    },
    env: input.env,
    retry: input.retry,
  }).pipe(
    Effect.timeout(
      input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : AUDIT_CHAIN_APPEND_TIMEOUT
    ),
    Effect.catchTag("TimeoutError", () => Effect.fail(new Error("audit chain append timed out"))),
    Effect.flatMap((row) =>
      row.id.trim()
        ? Effect.succeed(row.id)
        : Effect.fail(new Error("audit chain append returned an empty id"))
    )
  );

const flushByOrg = new Map<string, Promise<void>>();

/** Test helper — drop in-flight per-org flush chains between cases. */
export const resetMissedAgentChatAuditFlushForTests = (): void => {
  flushByOrg.clear();
};

/**
 * Test-only hold used by the two-process flush test. After a flush has read the
 * missed queue, wait until the hold file is removed so both processes overlap.
 * Ignored unless the e2e harness is on.
 */
async function waitIfFlushHoldRequested(env: NodeJS.ProcessEnv | undefined): Promise<void> {
  const source = env ?? process.env;
  if (source.CLAWQL_E2E_HARNESS !== "1") return;
  const holdPath = source.CLAWQL_AGENT_CHAT_FLUSH_HOLD?.trim() ?? "";
  if (!holdPath) return;
  await writeFile(`${holdPath}.${process.pid}`, `${process.pid}\n`, "utf8");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      await access(holdPath);
    } catch (cause: unknown) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw cause;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`flush hold timed out: ${holdPath}`);
}

async function flushMissedAgentChatAuditUnlocked(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly deadlineMs?: number;
}): Promise<void> {
  const path = await missedAuditPath(input.orgId, input.env);
  const pending = asMissedRecords(await readJsonObjectFile(path, input.env));
  if (pending.length === 0) return;
  await waitIfFlushHoldRequested(input.env);
  const savedIds = new Set<string>();
  const deadline = input.deadlineMs ?? Date.now() + 10_000;
  for (const record of pending) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await Effect.runPromise(
        appendAuditChainEffect({
          orgId: record.orgId,
          actor: record.actor,
          action: record.action,
          outcome: record.outcome,
          tone: record.tone,
          env: input.env,
          id: record.id,
          time: record.time,
          retry: true,
          timeoutMs: remaining,
        })
      );
      savedIds.add(record.id);
    } catch {
      // Stop at the first failed or timed-out record. Later records stay queued.
      break;
    }
  }
  if (savedIds.size === 0) return;
  await updateJsonObject(
    path,
    (current) => ({
      records: asMissedRecords(current).filter((record) => !savedIds.has(record.id)),
    }),
    input.env
  );
}

export async function flushMissedAgentChatAudit(input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly deadlineMs?: number;
}): Promise<void> {
  const orgId = input.orgId.trim();
  if (!orgId) return;
  const path = await missedAuditPath(orgId, input.env);
  const previous = flushByOrg.get(path) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() =>
      withWxFileLock(
        `${path}.flush`,
        () =>
          flushMissedAgentChatAuditUnlocked({
            orgId,
            env: input.env,
            deadlineMs: input.deadlineMs,
          }),
        {
          timeoutMs: 30_000,
          label: `missed Agent Chat audit flush ${orgId}`,
        }
      )
    );
  flushByOrg.set(path, run);
  try {
    await run;
  } catch {
    // Flush is best-effort; the next successful audit tries again.
  } finally {
    if (flushByOrg.get(path) === run) flushByOrg.delete(path);
  }
}

export async function keepMissedAgentChatAudit(input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly env?: NodeJS.ProcessEnv;
  readonly id?: string;
  readonly time?: string;
}): Promise<void> {
  const orgId = input.orgId.trim();
  if (!orgId) return;
  captureManagedServerError(new Error("Agent Chat audit record could not be saved"), {
    route: "agent-chat-audit",
    orgId,
  });
  try {
    const path = await missedAuditPath(orgId, input.env);
    const attempt = allocateAuditAttempt({ ...input, orgId });
    await updateJsonObject(
      path,
      (current) => {
        const records = asMissedRecords(current);
        if (records.some((record) => record.id === attempt.id)) {
          return { records };
        }
        records.push({
          id: attempt.id,
          orgId,
          actor: input.actor,
          action: input.action,
          outcome: input.outcome,
          tone: input.tone,
          time: input.time ?? attempt.time,
        });
        return { records };
      },
      input.env
    );
  } catch {
    captureManagedServerError(new Error("Missed Agent Chat audit record could not be queued"), {
      route: "agent-chat-audit",
      orgId,
    });
  }
}

export async function audit(
  orgId: string,
  actor: string,
  action: AuditActionName,
  outcome: string,
  tone: "ok" | "warn" | "danger",
  env?: NodeJS.ProcessEnv
): Promise<(AuditAttempt & { readonly saved: boolean }) | null> {
  const attempt = allocateAuditAttempt({ orgId, actor, action, outcome });
  const deadline = Date.now() + 10_000;
  try {
    await flushMissedAgentChatAudit({ orgId, env, deadlineMs: deadline });
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("audit chain append timed out");
    const id = await Effect.runPromise(
      appendAuditChainEffect({
        orgId,
        actor,
        action,
        outcome,
        tone,
        env,
        id: attempt.id,
        time: attempt.time,
        timeoutMs: remaining,
      })
    );
    return { id, time: attempt.time, saved: true };
  } catch {
    return { id: attempt.id, time: attempt.time, saved: false };
  }
}

export function savedAuditId(
  result: { readonly id: string; readonly saved: boolean } | null
): string | null {
  return result?.saved ? result.id : null;
}

/** Allow paths must stop when the audit record cannot be saved. */
export async function auditRequired(
  orgId: string,
  actor: string,
  action: AuditActionName,
  outcome: string,
  tone: "ok" | "warn" | "danger",
  env?: NodeJS.ProcessEnv
): Promise<string> {
  const saved = await audit(orgId, actor, action, outcome, tone, env);
  if (!saved?.saved) {
    captureManagedServerError(
      new Error("Approval refused because the audit record could not be saved"),
      {
        route: "agent-chat-audit",
        orgId,
      }
    );
    throw new Error(APPROVAL_AUDIT_FAILED);
  }
  return saved.id;
}

/** Reject and stop still apply when audit is down; keep the missing record. */
export async function auditOrKeep(input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly env?: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const saved = await audit(
    input.orgId,
    input.actor,
    input.action,
    input.outcome,
    input.tone,
    input.env
  );
  if (!saved?.saved) {
    await keepMissedAgentChatAudit({
      ...input,
      id: saved?.id,
      time: saved?.time,
    });
    return null;
  }
  return saved.id;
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
      ? savedAuditId(
          yield* Effect.promise(() =>
            audit(
              input.orgId!,
              "agent-chat",
              "agent_chat.checkpoint",
              `${checkpoint.id} session=${input.session.id}`,
              "ok",
              input.env
            )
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
