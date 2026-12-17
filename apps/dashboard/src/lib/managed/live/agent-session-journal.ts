/**
 * Org-scoped Cloud Agent Chat journal.
 * Durable under Dashboard/agent-sessions.json. Multi-tenant paths stay partitioned.
 */
import { randomBytes } from "node:crypto";

import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type AgentChatMessageRole = "operator" | "agent" | "system";

export type AgentChatMessage = {
  readonly id: string;
  readonly role: AgentChatMessageRole;
  readonly text: string;
  readonly at: string;
};

export type AgentChatActivityKind = "thought" | "tool" | "status" | "reply";

export type AgentChatActivity = {
  readonly id: string;
  readonly kind: AgentChatActivityKind;
  readonly title: string;
  readonly detail: string;
  readonly at: string;
};

export type AgentChatChange = {
  readonly path: string;
  readonly status: "added" | "removed" | "changed";
  readonly diff: string;
};

export type AgentChatQueuedPrompt = {
  readonly id: string;
  readonly text: string;
  readonly at: string;
};

export type AgentChatSessionStatus = "blocked" | "waiting_approval" | "running" | "idle" | "ended";

export type AgentChatPendingPermission = {
  readonly id: string;
  readonly prompt: string;
  readonly createdAt: string;
};

export type AgentChatSession = {
  readonly id: string;
  readonly title: string;
  readonly status: AgentChatSessionStatus;
  readonly permissionPolicy: "approval-required";
  readonly codingAgent: string | null;
  readonly providerId: string | null;
  readonly providerLabel: string | null;
  readonly modelId: string | null;
  readonly reason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: readonly AgentChatMessage[];
  readonly pendingPermission: AgentChatPendingPermission | null;
  readonly workspaceLabel: string | null;
  readonly activity: readonly AgentChatActivity[];
  readonly changes: readonly AgentChatChange[];
  readonly queued: readonly AgentChatQueuedPrompt[];
};

type JournalFile = {
  version: 1;
  sessions: AgentChatSession[];
};

const locks = new Map<string, Promise<void>>();

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(
    key,
    prev.then(() => next)
  );
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

function parseJournal(path: string, parsed: Record<string, unknown>): JournalFile {
  if (parsed.version !== 1 || !Array.isArray(parsed.sessions)) {
    throw new Error(`corrupt agent session journal: ${path}`);
  }
  return {
    version: 1,
    sessions: (parsed.sessions as AgentChatSession[]).map((session) => ({
      ...session,
      workspaceLabel: session.workspaceLabel ?? null,
      activity: session.activity ?? [],
      changes: session.changes ?? [],
      queued: session.queued ?? [],
    })),
  };
}

export const resolveAgentSessionJournalPathEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-sessions.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

async function readJournal(path: string): Promise<JournalFile> {
  const parsed = await readJsonObjectFile(path);
  if (!parsed) return { version: 1, sessions: [] };
  return parseJournal(path, parsed);
}

async function writeJournal(path: string, journal: JournalFile): Promise<void> {
  await writeJsonObjectFileAtomic(path, journal);
}

export const listAgentChatSessionsEffect = (input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<readonly AgentChatSession[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    const journal = yield* Effect.tryPromise({
      try: () => readJournal(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return [...journal.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  });

export const getAgentChatSessionEffect = (input: {
  readonly id: string;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession | null, Error> =>
  listAgentChatSessionsEffect(input).pipe(
    Effect.map((sessions) => sessions.find((session) => session.id === input.id) ?? null)
  );

export const mutateAgentChatJournalEffect = <A>(input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly mutate: (sessions: AgentChatSession[]) => {
    readonly sessions: AgentChatSession[];
    readonly result: A;
  };
}): Effect.Effect<A, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentSessionJournalPathEffect(input);
    return yield* Effect.tryPromise({
      try: () =>
        withLock(path, async () => {
          const journal = await readJournal(path);
          const next = input.mutate([...journal.sessions]);
          await writeJournal(path, { version: 1, sessions: next.sessions });
          return next.result;
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export function createAgentChatSession(input: {
  readonly title: string;
  readonly codingAgent: string | null;
  readonly providerId: string | null;
  readonly providerLabel: string | null;
  readonly modelId: string | null;
}): AgentChatSession {
  const at = nowIso();
  return {
    id: newId("acs"),
    title: input.title,
    status: "idle",
    permissionPolicy: "approval-required",
    codingAgent: input.codingAgent,
    providerId: input.providerId,
    providerLabel: input.providerLabel,
    modelId: input.modelId,
    reason: null,
    createdAt: at,
    updatedAt: at,
    messages: [],
    pendingPermission: null,
    workspaceLabel: null,
    activity: [],
    changes: [],
    queued: [],
  };
}

export function appendAgentChatActivity(
  session: AgentChatSession,
  kind: AgentChatActivityKind,
  title: string,
  detail: string
): AgentChatSession {
  const at = nowIso();
  const activity = session.activity ?? [];
  return {
    ...session,
    updatedAt: at,
    activity: [...activity, { id: newId("act"), kind, title, detail: detail.slice(0, 4_000), at }],
  };
}

export function appendAgentChatMessage(
  session: AgentChatSession,
  role: AgentChatMessageRole,
  text: string
): AgentChatSession {
  const at = nowIso();
  return {
    ...session,
    updatedAt: at,
    messages: [...session.messages, { id: newId("msg"), role, text, at }],
  };
}

export function replaceAgentChatSession(
  sessions: AgentChatSession[],
  next: AgentChatSession
): AgentChatSession[] {
  const index = sessions.findIndex((session) => session.id === next.id);
  if (index < 0) return [next, ...sessions];
  const copy = [...sessions];
  copy[index] = next;
  return copy;
}

export function sessionRowStatus(session: AgentChatSession): {
  readonly status: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly active: boolean;
} {
  if (session.status === "waiting_approval") {
    return { status: "Waiting on a person", tone: "warn", active: true };
  }
  if (session.status === "blocked") {
    return { status: "Blocked call", tone: "danger", active: false };
  }
  if (session.status === "running") {
    return { status: "Running", tone: "ok", active: true };
  }
  if (session.status === "ended") {
    return { status: "Ended", tone: "neutral", active: false };
  }
  return { status: "Idle", tone: "neutral", active: false };
}
