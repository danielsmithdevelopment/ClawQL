/**
 * Record that an Agent Chat thread read a private note. Guest links consult this.
 * The file stores session ids only — never titles or note paths.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";
import { dirname, join } from "node:path";

import { getMcpRequestContext } from "clawql-core";

export const PRIVATE_THREAD_FILE = "agent-chat-private-threads.json";

type PrivateThreadStore = {
  version: 1;
  sessions: Record<string, { usedPrivateNote: true; markedAt: string }>;
};

function storePathForVault(vault: string): string {
  return join(vault, "Dashboard", PRIVATE_THREAD_FILE);
}

export const markAgentChatThreadUsedPrivateNoteEffect = (input: {
  readonly vault: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: async () => {
      const sessionId = input.sessionId.trim();
      if (!sessionId) return;
      const path = storePathForVault(input.vault);
      await updateJsonObject(
        path,
        (current) => {
          const sessions =
            current &&
            typeof current === "object" &&
            current.sessions &&
            typeof current.sessions === "object"
              ? { ...(current.sessions as PrivateThreadStore["sessions"]) }
              : {};
          sessions[sessionId] = { usedPrivateNote: true, markedAt: new Date().toISOString() };
          return { version: 1, sessions };
        },
        input.env
      );
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export async function markCurrentTurnIfPrivateNote(input: {
  readonly vault: string;
  readonly markdown: string;
}): Promise<void> {
  await markReturnedPrivateNotes({ vault: input.vault, notes: [{ markdown: input.markdown }] });
}

/** Mark the current Agent Chat thread once, and only for private notes actually returned. */
export async function markReturnedPrivateNotes(input: {
  readonly vault: string;
  readonly notes: readonly { readonly markdown: string }[];
  /** Explicit Agent Chat session id when called outside an MCP request context. */
  readonly sessionId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<boolean> {
  const { noteAccessFromMarkdown } = await import("./can-read-note.js");
  const usedPrivate = input.notes.some(
    (note) => noteAccessFromMarkdown(note.markdown).visibility === "private"
  );
  if (!usedPrivate) return false;
  const explicitSessionId = input.sessionId?.trim();
  let sessionId = explicitSessionId;
  if (!sessionId) {
    const ctx = getMcpRequestContext();
    if (ctx?.tokenUse !== "agent-chat-turn") return false;
    sessionId = ctx.sessionId?.trim();
  }
  if (!sessionId) return false;
  await Effect.runPromise(
    markAgentChatThreadUsedPrivateNoteEffect({ vault: input.vault, sessionId, env: input.env })
  );
  return true;
}

export const agentChatThreadUsedPrivateNoteEffect = (input: {
  readonly vault: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<boolean, Error> =>
  Effect.tryPromise({
    try: async () => {
      const sessionId = input.sessionId.trim();
      if (!sessionId) return false;
      const parsed = await readJsonObjectFile(storePathForVault(input.vault), input.env);
      if (!parsed || typeof parsed !== "object") return false;
      const sessions = (parsed as PrivateThreadStore).sessions;
      return Boolean(sessions?.[sessionId]?.usedPrivateNote);
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Read `Dashboard/agent-chat-private-threads.json` once and return all marked session ids. */
export const listPrivateAgentChatThreadIdsEffect = (input: {
  readonly vault: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<ReadonlySet<string>, Error> =>
  Effect.tryPromise({
    try: async () => {
      const parsed = await readJsonObjectFile(storePathForVault(input.vault), input.env);
      if (!parsed || typeof parsed !== "object") return new Set<string>();
      const sessions = (parsed as PrivateThreadStore).sessions;
      if (!sessions || typeof sessions !== "object") return new Set<string>();
      const ids = new Set<string>();
      for (const [id, entry] of Object.entries(sessions)) {
        if (entry && typeof entry === "object" && entry.usedPrivateNote === true) {
          ids.add(id);
        }
      }
      return ids;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

/** Org home is the parent of Memory/ when the vault root is the org folder. */
export function orgHomeFromVault(vault: string): string {
  const trimmed = vault.replace(/[/\\]+$/, "");
  return trimmed.endsWith("/Memory") || trimmed.endsWith("\\Memory") ? dirname(trimmed) : trimmed;
}
