/**
 * Track C3 — revert a whole turn: restore workspace from the checkpoint's
 * before-snapshot, truncate journal after that turn, write WORM + activity.
 */
import { Effect } from "effect";

import { getAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { persistAgentChatTipSnapshotEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import {
  applyWorkspaceSnapshot,
  deserializeWorkspaceSnapshot,
  snapshotWorkspace,
} from "@/lib/managed/live/agent-chat-workspace";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const revertAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly sessionId: string;
  readonly checkpointRef: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) return yield* Effect.fail(new Error("Session not found"));
    if (session.status === "working" || session.status === "waiting_approval") {
      return yield* Effect.fail(
        new Error("Stop or finish the turn before reverting.")
      );
    }

    const checkpoint = yield* getAgentChatCheckpointEffect({
      orgId: input.orgId,
      env,
      sessionId: session.id,
      checkpointId: input.checkpointRef,
    });
    if (!checkpoint) return yield* Effect.fail(new Error("Checkpoint not found"));
    if (!checkpoint.beforeFiles) {
      return yield* Effect.fail(
        new Error(
          "This checkpoint has no before-snapshot (pre-C3). Revert needs a turn recorded after before-snapshots landed."
        )
      );
    }

    const workspace = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      env,
      segments: ["Dashboard", "agent-workspaces", session.id],
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

    const before = deserializeWorkspaceSnapshot(checkpoint.beforeFiles);
    const applied = yield* Effect.tryPromise({
      try: () => applyWorkspaceSnapshot(workspace, before),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const tip = yield* Effect.promise(() => snapshotWorkspace(workspace));
    yield* persistAgentChatTipSnapshotEffect({
      orgId: input.orgId,
      env,
      sessionId: session.id,
      snapshot: tip,
    });

    const wormEntryId = yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.orgId,
        actor: input.actor,
        action: "agent_chat.revert_turn",
        outcome: `${checkpoint.id}: restored ${applied.restored}, removed ${applied.removed}`,
        tone: "ok",
      },
      env
    ).pipe(
      Effect.map((id) => (id.trim() ? id : null)),
      Effect.catch(() => Effect.succeed(null as string | null))
    );

    const messageId = checkpoint.messageId;
    const messageIndex =
      messageId != null
        ? session.messages.findIndex((row) => row.id === messageId)
        : -1;
    // Keep messages up to (but not including) the tip message for that turn when known.
    const messages =
      messageIndex >= 0 ? session.messages.slice(0, messageIndex) : session.messages;

    const activityCutoff = session.activity.findIndex(
      (row) => row.checkpointRef === checkpoint.id
    );
    const activityBase =
      activityCutoff >= 0 ? session.activity.slice(0, activityCutoff) : session.activity;

    const skippedNote =
      applied.skipped.length > 0
        ? ` Skipped non-text paths: ${applied.skipped.slice(0, 5).join(", ")}.`
        : "";

    let next: AgentChatSession = {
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
    next = appendAgentChatActivity(
      next,
      "status",
      "Reverted turn",
      `Restored workspace from ${checkpoint.id} (${applied.restored} files written, ${applied.removed} removed).${skippedNote}`,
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
