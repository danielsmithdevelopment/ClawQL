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
import { invokeRunnerControlEffect } from "@/lib/managed/live/agent-chat-runner-control";
import {
  HostedExecutionBlockedError,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import {
  captureWorkspaceSnapshot,
  deserializeWorkspaceSnapshot,
  diffWorkspaceSnapshots,
  hideWhitespaceInDiff,
  serializeWorkspaceSnapshot,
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
  /** Set when a git workspace fell back to the file walk. */
  readonly fallbackNote: string | null;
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
): { readonly changes: AgentChatChange[]; readonly truncated: boolean } {
  const before = tip ?? new Map();
  const walk = diffWorkspaceSnapshots(before, live);
  return {
    truncated: walk.truncated,
    changes: walk.changes.map((change) =>
      agentPaths.has(change.path) || (change.renamedFrom && agentPaths.has(change.renamedFrom))
        ? { ...change, authoredBy: change.authoredBy ?? ("agent" as const) }
        : { ...change, authoredBy: "person" as const }
    ),
  };
}

async function walkDiffFallback(input: {
  readonly workspace: string;
  readonly scope: "branch" | "unstaged";
  readonly sessionId: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly agentPaths: ReadonlySet<string>;
  readonly reason: string | null;
}): Promise<{
  readonly changes: AgentChatChange[];
  readonly truncated: boolean;
  readonly fallbackNote: string | null;
}> {
  const live = await captureWorkspaceSnapshot(input.workspace);
  const fallbackNote = input.reason
    ? `Git diff failed (${input.reason}); used the file walk.`
    : null;
  if (input.scope === "branch") {
    const walk = diffWorkspaceSnapshots(new Map(), live.files, { authoredBy: "agent" });
    return {
      changes: walk.changes,
      truncated: live.truncated || walk.truncated,
      fallbackNote,
    };
  }
  const tip = await Effect.runPromise(
    readAgentChatTipSnapshotEffect({
      sessionId: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    })
  );
  const tagged = tagPersonEdits(tip, live.files, input.agentPaths);
  return {
    changes: tagged.changes,
    truncated: live.truncated || tagged.truncated,
    fallbackNote,
  };
}

export const listAgentChatDiffEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly scope: AgentChatDiffScope;
  readonly checkpointRef?: string | null;
  readonly hideWhitespace?: boolean;
  readonly personOnly?: boolean;
  readonly actorUserId?: string | null;
  readonly runnerTimeoutMs?: number;
  readonly runnerPollIntervalMs?: number;
}): Effect.Effect<AgentChatDiffModeResult, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (!session) {
      if (
        isHostedExecutionBlocked(env) &&
        (input.scope === "branch" || input.scope === "unstaged")
      ) {
        return yield* Effect.fail(
          new HostedExecutionBlockedError({ operation: "listAgentChatDiff" })
        );
      }
      return yield* Effect.fail(new Error("Session not found"));
    }

    if (isHostedExecutionBlocked(env)) {
      if (!session.runnerId?.trim()) {
        if (input.scope === "branch" || input.scope === "unstaged") {
          return yield* Effect.fail(
            new HostedExecutionBlockedError({ operation: "listAgentChatDiff" })
          );
        }
      } else {
        const scope =
          input.scope === "unstaged"
            ? ("uncommitted" as const)
            : input.scope === "branch"
              ? ("branch" as const)
              : ("turn" as const);
        const payload = (yield* invokeRunnerControlEffect({
          orgId: input.orgId ?? "",
          session,
          actorUserId: input.actorUserId?.trim() ?? "",
          command: {
            kind: "workspace.diff",
            scope,
            ...(input.checkpointRef?.trim() ? { checkpointId: input.checkpointRef.trim() } : {}),
            ...(input.hideWhitespace ? { hideWhitespace: true } : {}),
          },
          env,
          timeoutMs: input.runnerTimeoutMs,
          pollIntervalMs: input.runnerPollIntervalMs,
        })) as { changes?: AgentChatChange[]; truncated?: boolean };
        const raw = Array.isArray(payload?.changes) ? payload.changes : [];
        let normalized = raw.map((row) => normalizeAgentChatChange(row));
        if (input.personOnly) {
          normalized = normalized.filter((row) => row.authoredBy === "person");
        }
        if (input.hideWhitespace) {
          normalized = normalized.map((row) =>
            row.kind === "text" ? { ...row, diff: hideWhitespaceInDiff(row.diff) } : row
          );
        }
        return {
          scope: input.scope,
          changes: normalized,
          truncated: payload?.truncated === true,
          fallbackNote: null,
        };
      }
    }

    let changes: readonly AgentChatChange[] = [];
    let truncated = false;
    let fallbackNote: string | null = null;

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
        const attempted = yield* Effect.tryPromise({
          try: () =>
            input.scope === "branch"
              ? diffGitBranch(workspace, { env: input.env, authoredBy: "agent" })
              : diffGitUnstaged(workspace, { env: input.env, authoredBy: "agent" }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(
          Effect.map((git) => ({ ok: true as const, git })),
          Effect.catch((error) => Effect.succeed({ ok: false as const, error }))
        );
        if (attempted.ok) {
          truncated = attempted.git.truncated;
          const agentPaths = new Set((session.changes ?? []).map((row) => row.path));
          changes = attempted.git.changes.map((row) =>
            input.scope === "unstaged" &&
            !agentPaths.has(row.path) &&
            !(row.renamedFrom && agentPaths.has(row.renamedFrom))
              ? { ...row, authoredBy: "person" as const }
              : row
          );
        } else {
          const walked = yield* Effect.promise(() =>
            walkDiffFallback({
              workspace,
              scope: input.scope === "branch" ? "branch" : "unstaged",
              sessionId: input.sessionId,
              orgId: input.orgId,
              env: input.env,
              agentPaths: new Set((session.changes ?? []).map((row) => row.path)),
              reason: attempted.error.message,
            })
          );
          changes = walked.changes;
          truncated = walked.truncated;
          fallbackNote = walked.fallbackNote;
        }
      } else {
        const walked = yield* Effect.promise(() =>
          walkDiffFallback({
            workspace,
            scope: input.scope === "branch" ? "branch" : "unstaged",
            sessionId: input.sessionId,
            orgId: input.orgId,
            env: input.env,
            agentPaths: new Set((session.changes ?? []).map((row) => row.path)),
            reason: null,
          })
        );
        changes = walked.changes;
        truncated = walked.truncated;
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

    return { scope: input.scope, changes, truncated, fallbackNote };
  });
