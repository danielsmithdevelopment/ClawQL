/**
 * Track C3 — revert a whole turn: restore workspace from the checkpoint's
 * before-snapshot (file walk) or beforeGitRef (git restore), truncate journal
 * after that turn, write WORM + activity.
 */
import { randomBytes } from "node:crypto";

import { Effect } from "effect";

import { getAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { persistAgentChatTipSnapshotEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import { applyGitBeforeRef } from "@/lib/managed/live/agent-chat-git-checkpoint";
import {
  applyWorkspaceSnapshot,
  deserializeWorkspaceSnapshot,
  snapshotWorkspace,
  WORKSPACE_DIFF_MAX_CHANGES,
  WORKSPACE_SNAPSHOT_MAX_FILES,
} from "@/lib/managed/live/agent-chat-workspace";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  invokeRunnerControlEffect,
  requireRunnerSessionForControl,
} from "@/lib/managed/live/agent-chat-runner-control";
import {
  HostedExecutionBlockedError,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type AgentChatRevertPreviewFile = {
  readonly path: string;
  readonly action: "restore" | "delete";
};

export type AgentChatRevertPreviewResult = {
  readonly checkpointId: string;
  readonly files: readonly AgentChatRevertPreviewFile[];
  readonly truncated: boolean;
  readonly untrackedTruncated: boolean;
  readonly skippedPaths: readonly string[];
  readonly warning: string | null;
};

function truncateSessionAfterCheckpoint(
  session: AgentChatSession,
  checkpoint: { readonly id: string; readonly messageId: string | null }
): AgentChatSession {
  const messageId = checkpoint.messageId;
  const messageIndex =
    messageId != null ? session.messages.findIndex((row) => row.id === messageId) : -1;
  const messages = messageIndex >= 0 ? session.messages.slice(0, messageIndex) : session.messages;
  const activityCutoff = session.activity.findIndex((row) => row.checkpointRef === checkpoint.id);
  const activityBase =
    activityCutoff >= 0 ? session.activity.slice(0, activityCutoff) : session.activity;
  return {
    ...session,
    messages,
    activity: activityBase,
    changes: [],
    checkpointRef: null,
    status: "idle",
    reason: null,
    pendingPermission: null,
    updatedAt: new Date().toISOString(),
  };
}

export const previewRevertAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actorUserId?: string | null;
  readonly sessionId: string;
  readonly checkpointRef: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runnerTimeoutMs?: number;
  readonly runnerPollIntervalMs?: number;
}): Effect.Effect<AgentChatRevertPreviewResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const hosted = isHostedExecutionBlocked(env);
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) {
      if (hosted) {
        return yield* Effect.fail(
          new HostedExecutionBlockedError({ operation: "previewRevertAgentChatTurn" })
        );
      }
      return yield* Effect.fail(new Error("Session not found"));
    }

    const runnerHosted = hosted && Boolean(session.runnerId?.trim());
    if (hosted && !runnerHosted) {
      return yield* Effect.fail(
        new HostedExecutionBlockedError({ operation: "previewRevertAgentChatTurn" })
      );
    }

    if (runnerHosted) {
      yield* Effect.try({
        try: () =>
          requireRunnerSessionForControl({
            session,
            actorUserId: input.actorUserId?.trim() ?? "",
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const checkpoint = yield* getAgentChatCheckpointEffect({
      orgId: input.orgId,
      env,
      sessionId: session.id,
      checkpointId: input.checkpointRef,
    });
    if (!checkpoint) return yield* Effect.fail(new Error("Checkpoint not found"));

    if (checkpoint.unrevertibleReason?.trim()) {
      return yield* Effect.fail(
        new Error(
          `This checkpoint is no longer revertible (${checkpoint.unrevertibleReason.trim()}).`
        )
      );
    }

    if (runnerHosted) {
      const payload = (yield* invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId?.trim() ?? "",
        command: { kind: "checkpoint.preview", checkpointId: checkpoint.id },
        env,
        timeoutMs: input.runnerTimeoutMs,
        pollIntervalMs: input.runnerPollIntervalMs,
      })) as Partial<AgentChatRevertPreviewResult> | null;
      const files = Array.isArray(payload?.files)
        ? payload.files
            .filter(
              (row): row is AgentChatRevertPreviewFile =>
                Boolean(row) &&
                typeof row.path === "string" &&
                (row.action === "restore" || row.action === "delete")
            )
            .map((row) => ({ path: row.path, action: row.action }))
        : [];
      const skippedPaths = Array.isArray(payload?.skippedPaths)
        ? payload.skippedPaths.filter((p): p is string => typeof p === "string")
        : [];
      return {
        checkpointId: checkpoint.id,
        files,
        truncated: payload?.truncated === true,
        untrackedTruncated: payload?.untrackedTruncated === true,
        skippedPaths,
        warning: typeof payload?.warning === "string" ? payload.warning : null,
      };
    }

    const files: AgentChatRevertPreviewFile[] = (checkpoint.changes ?? []).map((change) => ({
      path: change.path,
      action: change.status === "added" || change.status === "renamed" ? "delete" : "restore",
    }));
    return {
      checkpointId: checkpoint.id,
      files,
      truncated: checkpoint.changesTruncated === true,
      untrackedTruncated: false,
      skippedPaths: [],
      warning: null,
    };
  });

/** Paths the turn created (added) or renamed onto — only these may be unlinked on revert. */
export function removablePathsFromCheckpointChanges(
  changes: readonly { readonly path: string; readonly status: string }[]
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const change of changes) {
    if (change.status === "added" || change.status === "renamed") {
      out.add(change.path);
    }
  }
  return out;
}

/**
 * After the irreversible restore, outcome seal must not abort journal sync.
 * Retry once; on persistent failure degrade (caller records seal-failed).
 */
export const trySealRevertOutcomeEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly intentId: string;
  readonly outcomeText: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly wormEntryId: string | null; readonly sealFailed: boolean }, never> => {
  const env = input.env ?? process.env;
  const attempt = (): Effect.Effect<string, Error> => {
    if (env.CLAWQL_AGENT_CHAT_REVERT_FAIL_OUTCOME_SEAL === "1") {
      return Effect.fail(new Error("forced outcome seal failure"));
    }
    const outcomeId = `aud_${randomBytes(8).toString("hex")}`;
    return appendManagedAuditChainEntryEffect({
      entry: {
        id: outcomeId,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: "agent_chat.revert_turn",
        outcome: `${input.outcomeText}; intent=${input.intentId}`,
        tone: "ok",
      },
      env,
    }).pipe(Effect.map((row) => row.id));
  };

  return attempt().pipe(
    Effect.catch(() => attempt()),
    Effect.map((wormEntryId) => ({ wormEntryId, sealFailed: false as const })),
    Effect.catch(() => Effect.succeed({ wormEntryId: null, sealFailed: true as const }))
  );
};

export const revertAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly actorUserId?: string | null;
  readonly sessionId: string;
  readonly checkpointRef: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runnerTimeoutMs?: number;
  readonly runnerPollIntervalMs?: number;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const hosted = isHostedExecutionBlocked(env);
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) {
      if (hosted) {
        return yield* Effect.fail(
          new HostedExecutionBlockedError({ operation: "revertAgentChatTurn" })
        );
      }
      return yield* Effect.fail(new Error("Session not found"));
    }

    const runnerHosted = hosted && Boolean(session.runnerId?.trim());
    if (hosted && !runnerHosted) {
      return yield* Effect.fail(
        new HostedExecutionBlockedError({ operation: "revertAgentChatTurn" })
      );
    }

    if (runnerHosted) {
      yield* Effect.try({
        try: () =>
          requireRunnerSessionForControl({
            session,
            actorUserId: input.actorUserId?.trim() ?? "",
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if (session.status === "working" || session.status === "waiting_approval") {
      return yield* Effect.fail(new Error("Stop or finish the turn before reverting."));
    }

    const checkpoint = yield* getAgentChatCheckpointEffect({
      orgId: input.orgId,
      env,
      sessionId: session.id,
      checkpointId: input.checkpointRef,
    });
    if (!checkpoint) return yield* Effect.fail(new Error("Checkpoint not found"));

    if (checkpoint.unrevertibleReason?.trim()) {
      return yield* Effect.fail(
        new Error(
          `This checkpoint is no longer revertible (${checkpoint.unrevertibleReason.trim()}).`
        )
      );
    }

    const beforeGitRef =
      typeof checkpoint.beforeGitRef === "string" && checkpoint.beforeGitRef.trim()
        ? checkpoint.beforeGitRef.trim()
        : null;
    const hasBeforeFiles = Boolean(checkpoint.beforeFiles);
    if (!runnerHosted && !beforeGitRef && !hasBeforeFiles) {
      return yield* Effect.fail(
        new Error(
          "This checkpoint has no before-snapshot (pre-C3). Revert needs a turn recorded after before-snapshots landed."
        )
      );
    }

    if (runnerHosted) {
      const intentId = `aud_${randomBytes(8).toString("hex")}`;
      yield* appendManagedAuditChainEntryEffect({
        entry: {
          id: intentId,
          orgId: input.orgId,
          time: clockTime(),
          actor: input.actor,
          action: "agent_chat.revert_turn",
          outcome: `${checkpoint.id}: sealing before runner rewind`,
          tone: "ok",
        },
        env,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new Error(
              `Revert refused: could not seal audit record (${cause instanceof Error ? cause.message : String(cause)}).`
            )
        )
      );

      const payload = (yield* invokeRunnerControlEffect({
        orgId: input.orgId,
        session,
        actorUserId: input.actorUserId?.trim() ?? "",
        command: { kind: "checkpoint.rewind", checkpointId: checkpoint.id },
        env,
        timeoutMs: input.runnerTimeoutMs,
        pollIntervalMs: input.runnerPollIntervalMs,
      })) as { paths?: string[]; restored?: unknown; removed?: unknown };
      const paths = Array.isArray(payload?.paths) ? payload.paths : [];
      // Older runners report only the paths.
      const counts =
        typeof payload?.restored === "number" && typeof payload?.removed === "number"
          ? `restored ${payload.restored}, removed ${payload.removed}`
          : "counts not reported by this runner version";

      const outcomeSeal = yield* trySealRevertOutcomeEffect({
        orgId: input.orgId,
        actor: input.actor,
        intentId,
        outcomeText: `${checkpoint.id}: runner_rewind ${counts}, paths ${paths.length}`,
        env,
      });

      const activityDetail =
        paths.length > 0
          ? `Files that changed: ${paths.slice(0, 12).join(", ")}${paths.length > 12 ? ", …" : ""}`
          : "Workspace restored on your computer.";
      let next = truncateSessionAfterCheckpoint(session, checkpoint);
      next = appendAgentChatActivity(
        next,
        "status",
        outcomeSeal.sealFailed
          ? "Rewound on your computer (seal failed)"
          : "Rewound on your computer",
        activityDetail,
        {
          wormEntryId: outcomeSeal.wormEntryId,
          checkpointRef: checkpoint.id,
        }
      );
      yield* mutateAgentChatJournalEffect({
        orgId: input.orgId,
        env,
        mutate: (sessions) => {
          const without = sessions.filter((row) => row.id !== next.id);
          return { sessions: [...without, next], result: true };
        },
      });
      const reloaded = yield* getAgentChatSessionEffect({
        id: next.id,
        orgId: input.orgId,
        env,
      });
      return reloaded ?? next;
    }

    // File-walk restore refuses truncated caps. Git restore can still restore tracked
    // files when the walk was truncated; change-list truncation only risks leftover
    // untracked additions beyond the recorded removeOnly set.
    if (!beforeGitRef) {
      if (checkpoint.beforeFilesTruncated) {
        return yield* Effect.fail(
          new Error(
            `This checkpoint's before-snapshot hit the ${WORKSPACE_SNAPSHOT_MAX_FILES}-file cap and is incomplete. Revert refused — restore would be partial and unsafe to claim.`
          )
        );
      }
      if (checkpoint.changesTruncated) {
        return yield* Effect.fail(
          new Error(
            `This checkpoint's change list hit the ${WORKSPACE_DIFF_MAX_CHANGES}-change cap and is incomplete. Revert refused — added paths beyond the cap would be left behind without saying so.`
          )
        );
      }
    }

    const workspace = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      env,
      segments: ["Dashboard", "agent-workspaces", session.id],
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

    // Seal intent first (fail closed). An irreversible restore must not proceed unsealed.
    const intentId = `aud_${randomBytes(8).toString("hex")}`;
    yield* appendManagedAuditChainEntryEffect({
      entry: {
        id: intentId,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: "agent_chat.revert_turn",
        outcome: `${checkpoint.id}: sealing before workspace restore`,
        tone: "ok",
      },
      env,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            `Revert refused: could not seal audit record (${cause instanceof Error ? cause.message : String(cause)}).`
          )
      )
    );

    const removeOnly = removablePathsFromCheckpointChanges(checkpoint.changes);
    const beforeUntrackedPaths = Array.isArray(checkpoint.beforeUntrackedPaths)
      ? checkpoint.beforeUntrackedPaths.filter((path): path is string => typeof path === "string")
      : null;

    let outcomeText: string;
    let activityTitleBase: string;
    let activityDetailCore: string;
    let skippedNote = "";
    let droppedTotal = 0;
    let truncatedAdditionsNote = "";

    if (beforeGitRef) {
      const applied = yield* Effect.tryPromise({
        try: () =>
          applyGitBeforeRef(workspace, beforeGitRef, {
            removeOnly,
            beforeUntrackedPaths,
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      droppedTotal = applied.droppedUnsafe;
      outcomeText = `${checkpoint.id}: git_restore ref=${beforeGitRef.slice(0, 12)} removed ${applied.removed}, dropped_unsafe ${applied.droppedUnsafe}`;
      activityTitleBase = "Reverted tracked files (git)";
      activityDetailCore = applied.removedViaPorcelain
        ? `Restored tracked files from git ref ${beforeGitRef.slice(0, 12)}… (${applied.removed} untracked addition${applied.removed === 1 ? "" : "s"} removed via porcelain).`
        : `Restored tracked files from git ref ${beforeGitRef.slice(0, 12)}… (${applied.removed} recorded addition${applied.removed === 1 ? "" : "s"} removed).`;
      // Porcelain delta closes the leftover-additions gap; only warn when falling back
      // to the capped change list for removals.
      if (!applied.removedViaPorcelain && checkpoint.changesTruncated) {
        truncatedAdditionsNote = ` Change list hit the ${WORKSPACE_DIFF_MAX_CHANGES}-change cap — untracked additions beyond the recorded set may remain.`;
      }
      if (checkpoint.beforeFilesTruncated) {
        truncatedAdditionsNote += ` File-walk before-snapshot was truncated; git restore covered tracked paths instead.`;
      }
    } else {
      const decoded = deserializeWorkspaceSnapshot(checkpoint.beforeFiles, {
        root: workspace,
      });
      const applied = yield* Effect.tryPromise({
        try: () =>
          applyWorkspaceSnapshot(workspace, decoded.files, {
            removeOnly,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });

      droppedTotal = decoded.dropped + applied.droppedUnsafe;
      outcomeText = `${checkpoint.id}: restored ${applied.restored}, removed ${applied.removed}, skipped ${applied.skipped.length}, dropped_unsafe ${droppedTotal}`;
      activityTitleBase = "Reverted text changes";
      activityDetailCore = `Restored workspace from ${checkpoint.id} (${applied.restored} files written, ${applied.removed} removed).`;
      const skippedCount = applied.skipped.length;
      const skippedPreview = applied.skipped.slice(0, 5).join(", ");
      skippedNote =
        skippedCount > 0
          ? ` Skipped ${skippedCount} non-text path${skippedCount === 1 ? "" : "s"} (binary or too large)${
              skippedPreview
                ? `: ${skippedPreview}${skippedCount > 5 ? `, …and ${skippedCount - 5} more` : ""}`
                : ""
            }.`
          : "";
    }

    // After the irreversible act, obligation flips from refusing to recording.
    // Retry outcome seal once; on persistent failure degrade — keep disk/journal aligned.
    const outcomeSeal = yield* trySealRevertOutcomeEffect({
      orgId: input.orgId,
      actor: input.actor,
      intentId,
      outcomeText,
      env,
    });
    const wormEntryId = outcomeSeal.wormEntryId;

    const tip = yield* Effect.promise(() => snapshotWorkspace(workspace));
    yield* persistAgentChatTipSnapshotEffect({
      orgId: input.orgId,
      env,
      sessionId: session.id,
      snapshot: tip,
    });

    let next = truncateSessionAfterCheckpoint(session, checkpoint);

    const droppedNote =
      droppedTotal > 0
        ? ` Dropped ${droppedTotal} unsafe snapshot key${droppedTotal === 1 ? "" : "s"} (absolute or ..).`
        : "";
    const sealNote = outcomeSeal.sealFailed
      ? ` Outcome audit seal failed after restore (intent ${intentId}); disk and journal stay aligned.`
      : "";

    next = appendAgentChatActivity(
      next,
      "status",
      outcomeSeal.sealFailed ? `${activityTitleBase} (seal failed)` : activityTitleBase,
      `${activityDetailCore}${skippedNote}${droppedNote}${truncatedAdditionsNote}${sealNote}`,
      {
        wormEntryId,
        checkpointRef: checkpoint.id,
      }
    );

    yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (sessions) => {
        const without = sessions.filter((row) => row.id !== next.id);
        return { sessions: [...without, next], result: true };
      },
    });

    const reloaded = yield* getAgentChatSessionEffect({
      id: next.id,
      orgId: input.orgId,
      env,
    });
    return reloaded ?? next;
  });
