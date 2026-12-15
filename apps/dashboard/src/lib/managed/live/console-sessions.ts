/**
 * Production console session lifecycle (idle / max / end-others / sign-out).
 * Durable under org-scoped $CLAWQL_HOME — does not require CLAWQL_E2E_HARNESS.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";

export type ConsoleDeviceSession = {
  readonly id: string;
  readonly device: string;
  readonly path: string;
  readonly signedInAt: string;
  lastActiveAt: string;
  ended: boolean;
};

export type ConsoleSessionStore = {
  readonly version: 1;
  readonly userId: string;
  readonly orgId: string;
  idleTimeoutMinutes: number;
  maxSessionMinutes: number;
  sessions: ConsoleDeviceSession[];
};

const DEFAULT_IDLE_MINUTES = 30;
const DEFAULT_MAX_MINUTES = 12 * 60;

const resolveStorePathEffect = (input: {
  readonly orgId: string;
  readonly userId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "console-sessions", `${sanitizeId(input.userId)}.json`],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));

function sanitizeId(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .slice(0, 120) || "user"
  );
}

function newSessionId(): string {
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function deviceLabel(req: Request): string {
  const ua = req.headers.get("user-agent") ?? "Unknown browser";
  if (/iphone|ipad/i.test(ua)) return "iPhone / iPad";
  if (/android/i.test(ua)) return "Android";
  if (/macintosh|mac os/i.test(ua)) return "Mac, browser";
  if (/windows/i.test(ua)) return "Windows, browser";
  if (/linux/i.test(ua)) return "Linux, browser";
  return "Browser session";
}

async function readStore(path: string): Promise<ConsoleSessionStore | null> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as ConsoleSessionStore;
    if (parsed?.version !== 1 || !Array.isArray(parsed.sessions)) return null;
    return parsed;
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw e;
  }
}

async function writeStore(path: string, store: ConsoleSessionStore): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(store, null, 2)}\n`, "utf8");
}

function ensureCurrentSession(
  store: ConsoleSessionStore,
  req: Request,
  returnPath: string
): { store: ConsoleSessionStore; currentId: string } {
  const now = new Date().toISOString();
  let current = store.sessions.find((s) => !s.ended);
  if (!current) {
    current = {
      id: newSessionId(),
      device: deviceLabel(req),
      path: returnPath,
      signedInAt: now,
      lastActiveAt: now,
      ended: false,
    };
    return {
      store: { ...store, sessions: [current, ...store.sessions] },
      currentId: current.id,
    };
  }
  current.lastActiveAt = now;
  return { store, currentId: current.id };
}

function snapshot(store: ConsoleSessionStore, currentId: string) {
  const active = store.sessions.filter((s) => !s.ended);
  const ended = store.sessions.filter((s) => s.ended);
  return {
    signedIn: active.length > 0,
    idleTimeoutMinutes: store.idleTimeoutMinutes,
    maxSessionMinutes: store.maxSessionMinutes,
    sessions: store.sessions.map((s) => ({
      id: s.id,
      device: s.device,
      path: s.path,
      ended: s.ended,
      signedInAt: s.signedInAt,
      lastActiveAt: s.lastActiveAt,
      current: s.id === currentId && !s.ended,
    })),
    returnPath: ended[0]?.path ?? active[0]?.path ?? "/home",
  };
}

export const loadOrInitConsoleSessionsEffect = (input: {
  readonly session: ManagedSession;
  readonly req: Request;
  readonly returnPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ store: ConsoleSessionStore; path: string; currentId: string }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveStorePathEffect({
      orgId: input.session.orgId,
      userId: input.session.userId,
      env,
    });
    const existing = yield* Effect.tryPromise({
      try: () => readStore(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const base: ConsoleSessionStore =
      existing ??
      ({
        version: 1,
        userId: input.session.userId,
        orgId: input.session.orgId,
        idleTimeoutMinutes: DEFAULT_IDLE_MINUTES,
        maxSessionMinutes: DEFAULT_MAX_MINUTES,
        sessions: [],
      } satisfies ConsoleSessionStore);
    const { store, currentId } = ensureCurrentSession(base, input.req, input.returnPath ?? "/home");
    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { store, path, currentId };
  });

export const enforceConsoleSessionsEffect = (input: {
  readonly session: ManagedSession;
  readonly req: Request;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly enforced: "idle" | "max" | null;
    readonly signedIn: boolean;
    readonly returnPath: string;
    readonly sessions: ReturnType<typeof snapshot>["sessions"];
    readonly source: "live";
  },
  Error
> =>
  Effect.gen(function* () {
    const loaded = yield* loadOrInitConsoleSessionsEffect(input);
    const { path, currentId } = loaded;
    let { store } = loaded;
    const now = Date.now();
    const idleMs = store.idleTimeoutMinutes * 60_000;
    const maxMs = store.maxSessionMinutes * 60_000;
    let reason: "idle" | "max" | null = null;
    let returnPath = "/home";

    for (const s of store.sessions) {
      if (s.ended) continue;
      const lastActive = Date.parse(s.lastActiveAt);
      const signedInAt = Date.parse(s.signedInAt);
      if (Number.isFinite(signedInAt) && now - signedInAt > maxMs) {
        s.ended = true;
        reason = "max";
        returnPath = s.path;
        continue;
      }
      if (Number.isFinite(lastActive) && now - lastActive > idleMs) {
        s.ended = true;
        reason = reason ?? "idle";
        returnPath = s.path;
      }
    }

    if (reason === "idle") {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "session.idle",
        outcome: "Signed out — idle timeout",
        tone: "warn",
      });
    } else if (reason === "max") {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "session.max",
        outcome: "Signed out — max session length",
        tone: "warn",
      });
    }

    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const snap = snapshot(store, currentId);
    return {
      ok: true as const,
      enforced: reason,
      signedIn: snap.signedIn,
      returnPath: reason ? returnPath : snap.returnPath,
      sessions: snap.sessions,
      source: "live" as const,
    };
  });

export const endOtherConsoleSessionsEffect = (input: {
  readonly session: ManagedSession;
  readonly req: Request;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly ended: number;
    readonly signedIn: boolean;
    readonly sessions: ReturnType<typeof snapshot>["sessions"];
    readonly source: "live";
  },
  Error
> =>
  Effect.gen(function* () {
    const { store, path, currentId } = yield* loadOrInitConsoleSessionsEffect(input);
    let ended = 0;
    for (const s of store.sessions) {
      if (s.ended || s.id === currentId) continue;
      s.ended = true;
      ended += 1;
    }
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "session.end_others",
      outcome:
        ended > 0
          ? `Signed out everywhere else (${ended} session${ended === 1 ? "" : "s"})`
          : "Signed out everywhere else (no other sessions)",
      tone: "warn",
    });
    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const snap = snapshot(store, currentId);
    return {
      ok: true as const,
      ended,
      signedIn: snap.signedIn,
      sessions: snap.sessions,
      source: "live" as const,
    };
  });

export const endSingleConsoleSessionEffect = (input: {
  readonly session: ManagedSession;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly ok: true; readonly ended: boolean; readonly source: "live" }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveStorePathEffect({
      orgId: input.session.orgId,
      userId: input.session.userId,
      env,
    });
    const store = yield* Effect.tryPromise({
      try: () => readStore(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!store) {
      return { ok: true as const, ended: false, source: "live" as const };
    }
    const target = store.sessions.find((s) => s.id === input.sessionId);
    if (!target || target.ended) {
      return { ok: true as const, ended: false, source: "live" as const };
    }
    target.ended = true;
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "session.end",
      outcome: `Signed out device: ${target.device}`,
      tone: "warn",
    });
    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { ok: true as const, ended: true, source: "live" as const };
  });

/**
 * End every console device session for a teammate (e.g. on org remove).
 * Does not require the target's live ManagedSession — only org + user ids.
 */
export const endAllConsoleSessionsForUserEffect = (input: {
  readonly orgId: string;
  readonly userId: string;
  readonly actorLabel: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly audit?: boolean;
}): Effect.Effect<{ readonly ended: number }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* resolveStorePathEffect({
      orgId: input.orgId,
      userId: input.userId,
      env,
    });
    const store = yield* Effect.tryPromise({
      try: () => readStore(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!store) {
      return { ended: 0 };
    }
    let ended = 0;
    for (const s of store.sessions) {
      if (s.ended) continue;
      s.ended = true;
      ended += 1;
    }
    if (ended === 0) {
      return { ended: 0 };
    }
    if (input.audit !== false) {
      yield* appendManagedAuditRuntimeEffect({
        orgId: input.orgId,
        actor: input.actorLabel,
        action: "session.end_all",
        outcome: `Ended ${ended} console session${ended === 1 ? "" : "s"} for removed member`,
        tone: "warn",
      });
    }
    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { ended };
  });
