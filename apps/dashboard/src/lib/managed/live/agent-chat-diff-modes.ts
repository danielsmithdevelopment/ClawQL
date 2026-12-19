/**
 * Track C2 — Agent Chat diff scopes (per turn / whole branch / unstaged).
 * Turn scope serves the checkpoint's recorded change list (populated via git
 * diff when the workspace had `.git`). Branch/unstaged prefer git on git
 * workspaces and fall back to snapshots otherwise.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { Effect } from "effect";

import { getAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import {
  deserializeWorkspaceSnapshot,
  diffWorkspaceSnapshots,
  hideWhitespaceInDiff,
  serializeWorkspaceSnapshot,
  snapshotWorkspace,
  type WorkspaceSnapshot,
} from "@/lib/managed/live/agent-chat-workspace";
import {
  diffGitBranch,
  diffGitUnstaged,
  workspaceHasGitDir,
} from "@/lib/managed/live/agent-chat-git-checkpoint";
import {
  getAgentChatSessionEffect,
  normalizeAgentChatChange,
  type AgentChatChange,
} from "@/lib/managed/live/agent-session-journal";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type AgentChatDiffScope = "turn" | "branch" | "unstaged";

export type AgentChatDiffModeResult = {
  readonly scope: AgentChatDiffScope;
  readonly changes: readonly AgentChatChange[];
  readonly truncated: boolean;
};

const tipSnapshotFile = (dir: string) => join(dir, "tip-snapshot.json");

export const persistAgentChatTipSnapshotEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly snapshot: WorkspaceSnapshot;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const dir = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      env: input.env,
      segments: ["Dashboard", "agent-checkpoints", input.sessionId],
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const path = tipSnapshotFile(dir);
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(
          path,
          `${JSON.stringify(
            {
              sessionId: input.sessionId,
              at: new Date().toISOString(),
              files: serializeWorkspaceSnapshot(input.snapshot),
            },
            null,
            2
          )}\n`,
          "utf8"
        );
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const readAgentChatTipSnapshotEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
}): Effect.Effect<WorkspaceSnapshot | null, Error> =>
  Effect.gen(function* () {
    const dir = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      env: input.env,
      segments: ["Dashboard", "agent-checkpoints", input.sessionId],
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    const path = tipSnapshotFile(dir);
    return yield* Effect.tryPromise({
      try: async () => {
        try {
          const raw = JSON.parse(await readFile(path, "utf8")) as {
            sessionId?: unknown;
            files?: unknown;
          };
          if (raw.sessionId !== input.sessionId) return null;
          return deserializeWorkspaceSnapshot(raw.files).files;
        } catch {
          return null;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

function tagPersonEdits(
  tip: WorkspaceSnapshot | null,
  live: WorkspaceSnapshot,
  agentPaths: ReadonlySet<string>
): AgentChatChange[] {
  const before = tip ?? new Map();
  const { changes } = diffWorkspaceSnapshots(before, live);
  return changes.map((change) =>
    agentPaths.has(change.path) || (change.renamedFrom && agentPaths.has(change.renamedFrom))
      ? { ...change, authoredBy: change.authoredBy ?? ("agent" as const) }
      : { ...change, authoredBy: "person" as const }
  );
}

export const listAgentChatDiffEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly scope: AgentChatDiffScope;
  readonly checkpointRef?: string | null;
  readonly hideWhitespace?: boolean;
  readonly personOnly?: boolean;
}): Effect.Effect<AgentChatDiffModeResult, Error> =>
  Effect.gen(function* () {
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!session) {
      return yield* Effect.fail(new Error("Session not found"));
    }

    let changes: readonly AgentChatChange[] = [];
    let truncated = false;

    if (input.scope === "turn") {
      if (input.checkpointRef) {
        const checkpoint = yield* getAgentChatCheckpointEffect({
          sessionId: input.sessionId,
          checkpointId: input.checkpointRef,
          orgId: input.orgId,
          env: input.env,
        });
        changes = (checkpoint?.changes ?? []).map((row) => normalizeAgentChatChange(row));
        truncated = checkpoint?.changesTruncated === true;
      } else {
        changes = (session.changes ?? []).map((row) => normalizeAgentChatChange(row));
        const latestId = session.checkpointRef?.trim();
        if (latestId) {
          const checkpoint = yield* getAgentChatCheckpointEffect({
            sessionId: input.sessionId,
            checkpointId: latestId,
            orgId: input.orgId,
            env: input.env,
          });
          truncated = checkpoint?.changesTruncated === true;
        }
      }
    } else {
      const workspace = yield* resolveManagedStorePathEffect({
        orgId: input.orgId,
        env: input.env,
        segments: ["Dashboard", "agent-workspaces", input.sessionId],
      }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
      const hasGit = yield* Effect.promise(() => workspaceHasGitDir(workspace));
      if (hasGit) {
        try {
          const git =
            input.scope === "branch"
              ? yield* Effect.promise(() =>
                  diffGitBranch(workspace, { env: input.env, authoredBy: "agent" })
                )
              : yield* Effect.promise(() =>
                  diffGitUnstaged(workspace, { env: input.env, authoredBy: "agent" })
                );
          truncated = git.truncated;
          const agentPaths = new Set((session.changes ?? []).map((row) => row.path));
          changes = git.changes.map((row) =>
            input.scope === "unstaged" &&
            !agentPaths.has(row.path) &&
            !(row.renamedFrom && agentPaths.has(row.renamedFrom))
              ? { ...row, authoredBy: "person" as const }
              : row
          );
        } catch {
          const live = yield* Effect.promise(() => snapshotWorkspace(workspace));
          if (input.scope === "branch") {
            const walk = diffWorkspaceSnapshots(new Map(), live, { authoredBy: "agent" });
            changes = walk.changes;
            truncated = walk.truncated;
          } else {
            const tip = yield* readAgentChatTipSnapshotEffect({
              sessionId: input.sessionId,
              orgId: input.orgId,
              env: input.env,
            });
            const agentPaths = new Set((session.changes ?? []).map((row) => row.path));
            changes = tagPersonEdits(tip, live, agentPaths);
          }
        }
      } else {
        const live = yield* Effect.promise(() => snapshotWorkspace(workspace));
        if (input.scope === "branch") {
          const walk = diffWorkspaceSnapshots(new Map(), live, { authoredBy: "agent" });
          changes = walk.changes;
          truncated = walk.truncated;
        } else {
          const tip = yield* readAgentChatTipSnapshotEffect({
            sessionId: input.sessionId,
            orgId: input.orgId,
            env: input.env,
          });
          const agentPaths = new Set((session.changes ?? []).map((row) => row.path));
          changes = tagPersonEdits(tip, live, agentPaths);
        }
      }
    }

    if (input.personOnly) {
      changes = changes.filter((row) => row.authoredBy === "person");
    }
    if (input.hideWhitespace) {
      changes = changes.map((row) =>
        row.kind === "text" ? { ...row, diff: hideWhitespaceInDiff(row.diff) } : row
      );
    }

    return { scope: input.scope, changes, truncated };
  });
