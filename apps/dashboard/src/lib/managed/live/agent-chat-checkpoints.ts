/**
 * Per-turn workspace checkpoints for Cloud Agent Chat (Track C1).
 * Durable under Dashboard/agent-checkpoints/<sessionId>/<ckptId>.json.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  deletePostgresJsonObjectsByPrefix,
  orgIdFromStatePath,
  relativeStatePath,
  resolveStateHome,
  stateDatabaseUrl,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { AgentChatChange } from "@/lib/managed/live/agent-session-journal";
import type { WorkspaceFileEntry } from "@/lib/managed/live/agent-chat-workspace";

export type AgentChatCheckpoint = {
  readonly id: string;
  readonly sessionId: string;
  readonly at: string;
  readonly messageId: string | null;
  readonly changes: readonly AgentChatChange[];
  /** Track C3: serialized workspace before this turn (text files only usable for restore). */
  readonly beforeFiles?: Record<string, WorkspaceFileEntry> | null;
  /**
   * L2 / C3: git object name (`stash create` or HEAD) when the workspace had `.git`.
   * Prefer this for restore over the ≤200-file walk when present.
   */
  readonly beforeGitRef?: string | null;
  /**
   * Untracked paths present before the turn (`git status --porcelain`).
   * Revert deletes current untracked minus this set (never a blind clean).
   */
  readonly beforeUntrackedPaths?: readonly string[] | null;
  /** True when the before-snapshot walk hit WORKSPACE_SNAPSHOT_MAX_FILES. */
  readonly beforeFilesTruncated?: boolean;
  /** True when the change list hit WORKSPACE_DIFF_MAX_CHANGES (40) / git soft cap. */
  readonly changesTruncated?: boolean;
  /** True when untracked files exceeded the runner checkpoint byte cap. */
  readonly untrackedTruncated?: boolean;
  /** Untracked paths skipped because they exceeded the runner checkpoint byte cap. */
  readonly skippedPaths?: readonly string[];
  /**
   * Set when the git anchor was explicitly deleted (e.g. worktree teardown).
   * Revert must refuse git restore for these rows — the stash object is gone.
   */
  readonly unrevertibleReason?: string | null;
};

function newCheckpointId(): string {
  return `ckpt_${randomBytes(6).toString("hex")}`;
}

const resolveCheckpointDirEffect = (input: {
  readonly orgId?: string | null;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    env: input.env,
    segments: ["Dashboard", "agent-checkpoints", input.sessionId],
  });

/** T42 — server stores checkpoint metadata only for runner-hosted threads (no beforeFiles). */
export const persistRunnerHostedCheckpointEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly checkpointId: string;
  readonly messageId?: string | null;
  readonly changeCount?: number;
  readonly changesTruncated?: boolean;
  readonly untrackedTruncated?: boolean;
  readonly skippedPaths?: readonly string[];
  readonly at?: string;
}): Effect.Effect<AgentChatCheckpoint, Error> =>
  Effect.gen(function* () {
    const dir = yield* resolveCheckpointDirEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    });
    const id = input.checkpointId.trim();
    if (!id || id.includes("/") || id.includes("..") || !id.startsWith("ckpt_")) {
      return yield* Effect.fail(new Error("Invalid checkpoint id"));
    }
    const checkpoint: AgentChatCheckpoint = {
      id,
      sessionId: input.sessionId,
      at: input.at ?? new Date().toISOString(),
      messageId: input.messageId ?? null,
      changes: [],
      beforeFiles: null,
      beforeGitRef: null,
      beforeUntrackedPaths: null,
      beforeFilesTruncated: false,
      changesTruncated: input.changesTruncated === true,
      ...(input.untrackedTruncated ? { untrackedTruncated: true } : {}),
      ...(input.skippedPaths && input.skippedPaths.length > 0
        ? { skippedPaths: [...input.skippedPaths] }
        : {}),
    };
    const path = join(dir, `${checkpoint.id}.json`);
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return checkpoint;
  });

export const persistAgentChatCheckpointEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly messageId?: string | null;
  readonly changes: readonly AgentChatChange[];
  readonly beforeFiles?: Record<string, WorkspaceFileEntry> | null;
  readonly beforeGitRef?: string | null;
  readonly beforeUntrackedPaths?: readonly string[] | null;
  readonly beforeFilesTruncated?: boolean;
  readonly changesTruncated?: boolean;
  readonly at?: string;
}): Effect.Effect<AgentChatCheckpoint, Error> =>
  Effect.gen(function* () {
    const dir = yield* resolveCheckpointDirEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    });
    const checkpoint: AgentChatCheckpoint = {
      id: newCheckpointId(),
      sessionId: input.sessionId,
      at: input.at ?? new Date().toISOString(),
      messageId: input.messageId ?? null,
      changes: input.changes,
      beforeFiles: input.beforeFiles ?? null,
      beforeGitRef: input.beforeGitRef ?? null,
      beforeUntrackedPaths: input.beforeUntrackedPaths ?? null,
      beforeFilesTruncated: input.beforeFilesTruncated === true,
      changesTruncated: input.changesTruncated === true,
    };
    const path = join(dir, `${checkpoint.id}.json`);
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return checkpoint;
  });

export const getAgentChatCheckpointEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly checkpointId: string;
}): Effect.Effect<AgentChatCheckpoint | null, Error> =>
  Effect.gen(function* () {
    const id = input.checkpointId.trim();
    if (!id || id.includes("/") || id.includes("..") || !id.startsWith("ckpt_")) {
      return null;
    }
    const dir = yield* resolveCheckpointDirEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    });
    const path = join(dir, `${id}.json`);
    return yield* Effect.tryPromise({
      try: async () => {
        try {
          const raw = await readFile(path, "utf8");
          const parsed = JSON.parse(raw) as AgentChatCheckpoint;
          if (parsed.sessionId !== input.sessionId || parsed.id !== id) return null;
          return parsed;
        } catch {
          return null;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const listAgentChatCheckpointsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
}): Effect.Effect<readonly AgentChatCheckpoint[], Error> =>
  Effect.gen(function* () {
    const dir = yield* resolveCheckpointDirEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    });
    return yield* Effect.tryPromise({
      try: async () => {
        let names: string[] = [];
        try {
          names = await readdir(dir);
        } catch {
          return [];
        }
        const out: AgentChatCheckpoint[] = [];
        for (const name of names) {
          if (!name.endsWith(".json") || !name.startsWith("ckpt_")) continue;
          try {
            const raw = await readFile(join(dir, name), "utf8");
            const parsed = JSON.parse(raw) as AgentChatCheckpoint;
            if (parsed.sessionId === input.sessionId && parsed.id) out.push(parsed);
          } catch {
            /* skip corrupt */
          }
        }
        return out;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * After worktree teardown deleted per-worktree git anchors, clear `beforeGitRef`
 * and stamp `unrevertibleReason` so revert cannot chase a dangling sha.
 */
export const markAgentChatCheckpointsUnrevertibleEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly sessionId: string;
  readonly reason: string;
  readonly checkpointIds?: readonly string[];
}): Effect.Effect<readonly string[], Error> =>
  Effect.gen(function* () {
    const reason = input.reason.trim() || "checkpoint anchors deleted";
    const listed = yield* listAgentChatCheckpointsEffect({
      orgId: input.orgId,
      env: input.env,
      sessionId: input.sessionId,
    });
    const allow = input.checkpointIds
      ? new Set(input.checkpointIds.map((id) => id.trim()).filter(Boolean))
      : null;
    const dir = yield* resolveCheckpointDirEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    });
    const marked: string[] = [];
    for (const row of listed) {
      if (allow && !allow.has(row.id)) continue;
      if (!row.beforeGitRef && row.unrevertibleReason) continue;
      const next: AgentChatCheckpoint = {
        ...row,
        beforeGitRef: null,
        unrevertibleReason: reason,
      };
      yield* Effect.tryPromise({
        try: () =>
          writeFile(join(dir, `${row.id}.json`), `${JSON.stringify(next, null, 2)}\n`, "utf8"),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      marked.push(row.id);
    }
    return marked;
  });

/**
 * Permanently delete `Dashboard/agent-checkpoints/<sessionId>/*` on disk and
 * any matching Postgres `clawql_state` rows when Postgres state is active (T35 Decision 8).
 */
export const deleteAgentChatCheckpointsForSessionEffect = (input: {
  readonly orgId?: string | null;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const dir = yield* resolveCheckpointDirEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    yield* Effect.tryPromise({
      try: async () => {
        await rm(dir, { recursive: true, force: true });
        if (stateDatabaseUrl(env)) {
          const home = resolveStateHome(env);
          const relDir = relativeStatePath(dir, home);
          const stateOrgId = orgIdFromStatePath(join(dir, "probe.json"), home);
          await deletePostgresJsonObjectsByPrefix({
            orgId: stateOrgId,
            pathPrefix: `${relDir}/`,
            env,
          });
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
