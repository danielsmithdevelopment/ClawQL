/**
 * Per-turn workspace checkpoints for Cloud Agent Chat (Track C1).
 * Durable under Dashboard/agent-checkpoints/<sessionId>/<ckptId>.json.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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
