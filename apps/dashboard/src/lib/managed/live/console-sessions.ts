/**
 * Production console session lifecycle (idle / max / end-others / end-one / sign-out).
 * Durable under org-scoped $CLAWQL_HOME — does not require CLAWQL_E2E_HARNESS.
 *
 * Device rows are tracked with a httpOnly cookie + optional JWT `session_id` so
 * ending a session can 401 the next request even before the access JWT expires.
 * Supabase revocation uses logout `scope=others` (GoTrue has no per-session
 * revoke API yet) — ending one other device therefore ends all other devices.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { Effect } from "effect";

import { decodeJwtPayload } from "@/lib/managed/access-token-lifetime";
import {
  readCookieValue,
  REFRESH_TOKEN_COOKIE,
  sessionCookieSecure,
} from "@/lib/managed/auth-cookies";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import type { ManagedSession } from "@/lib/managed/session";
import { revokeOtherSupabaseSessionsEffect } from "@/lib/managed/supabase-client";

/** httpOnly cookie binding this browser to a ConsoleDeviceSession.id */
export const DEVICE_SESSION_COOKIE = "clawql-console-device-session";

export type ConsoleDeviceSession = {
  readonly id: string;
  readonly device: string;
  readonly path: string;
  readonly signedInAt: string;
  lastActiveAt: string;
  ended: boolean;
  /** Supabase JWT `session_id` claim when known (for ended-session 401 gate). */
  supabaseSessionId?: string;
};

export type ConsoleSessionStore = {
  readonly version: 1;
  readonly userId: string;
  readonly orgId: string;
  idleTimeoutMinutes: number;
  maxSessionMinutes: number;
  sessions: ConsoleDeviceSession[];
};

export type ConsoleSessionSnapshotRow = {
  readonly id: string;
  readonly device: string;
  readonly path: string;
  readonly ended: boolean;
  readonly signedInAt: string;
  readonly lastActiveAt: string;
  readonly current: boolean;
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

/** Read JWT `session_id` without verifying (token already verified via /auth/v1/user). */
export function supabaseSessionIdFromAccessToken(
  accessToken: string | undefined
): string | undefined {
  if (!accessToken?.trim()) return undefined;
  const payload = decodeJwtPayload(accessToken);
  const sid = payload?.session_id;
  return typeof sid === "string" && sid.trim() ? sid.trim() : undefined;
}

export function readDeviceSessionCookie(req: Request): string | null {
  return readCookieValue(req.headers.get("cookie"), DEVICE_SESSION_COOKIE);
}

export function applyDeviceSessionCookie(
  store: {
    set: (
      name: string,
      value: string,
      options: {
        httpOnly: boolean;
        secure: boolean;
        sameSite: "lax";
        path: string;
        maxAge: number;
      }
    ) => void;
  },
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  store.set(DEVICE_SESSION_COOKIE, sessionId, {
    httpOnly: true,
    secure: sessionCookieSecure(env),
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
  });
}

export function clearDeviceSessionCookie(
  store: {
    set: (
      name: string,
      value: string,
      options: {
        httpOnly: boolean;
        secure: boolean;
        sameSite: "lax";
        path: string;
        maxAge: number;
      }
    ) => void;
  },
  env: NodeJS.ProcessEnv = process.env
): void {
  store.set(DEVICE_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: sessionCookieSecure(env),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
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
  returnPath: string,
  accessToken: string | undefined
): { store: ConsoleSessionStore; currentId: string } {
  const now = new Date().toISOString();
  const cookieId = readDeviceSessionCookie(req);
  const supabaseSessionId = supabaseSessionIdFromAccessToken(accessToken);

  if (cookieId) {
    const byCookie = store.sessions.find((s) => s.id === cookieId);
    if (byCookie && !byCookie.ended) {
      byCookie.lastActiveAt = now;
      if (supabaseSessionId) byCookie.supabaseSessionId = supabaseSessionId;
      return { store, currentId: byCookie.id };
    }
  }

  if (supabaseSessionId) {
    const bySid = store.sessions.find((s) => !s.ended && s.supabaseSessionId === supabaseSessionId);
    if (bySid) {
      bySid.lastActiveAt = now;
      return { store, currentId: bySid.id };
    }
  }

  const current: ConsoleDeviceSession = {
    id: newSessionId(),
    device: deviceLabel(req),
    path: returnPath,
    signedInAt: now,
    lastActiveAt: now,
    ended: false,
    ...(supabaseSessionId ? { supabaseSessionId } : {}),
  };
  return {
    store: { ...store, sessions: [current, ...store.sessions] },
    currentId: current.id,
  };
}

function snapshot(store: ConsoleSessionStore, currentId: string) {
  const active = store.sessions.filter((s) => !s.ended);
  const ended = store.sessions.filter((s) => s.ended);
  return {
    signedIn: active.length > 0,
    idleTimeoutMinutes: store.idleTimeoutMinutes,
    maxSessionMinutes: store.maxSessionMinutes,
    sessions: store.sessions.map((s): ConsoleSessionSnapshotRow => ({
      id: s.id,
      device: s.device,
      path: s.path,
      ended: s.ended,
      signedInAt: s.signedInAt,
      lastActiveAt: s.lastActiveAt,
      current: s.id === currentId && !s.ended,
    })),
    returnPath: ended[0]?.path ?? active[0]?.path ?? "/home",
    currentId,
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
    const { store, currentId } = ensureCurrentSession(
      base,
      input.req,
      input.returnPath ?? "/home",
      input.session.accessToken
    );
    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { store, path, currentId };
  });

/**
 * Fail closed when this request's device / Supabase session was previously ended.
 * Used by managed API auth so revoked devices get 401 on the next call.
 */
export const assertConsoleDeviceSessionNotRevokedEffect = (input: {
  readonly session: ManagedSession;
  readonly req: Request;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    // Mock / desktop fixtures have no durable multi-device store.
    if (input.session.mode !== "supabase") return;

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
    if (!store) return;

    const cookieId = readDeviceSessionCookie(input.req);
    if (cookieId) {
      const row = store.sessions.find((s) => s.id === cookieId);
      if (row?.ended) {
        return yield* Effect.fail(new Error("Device session ended"));
      }
    }

    const sid = supabaseSessionIdFromAccessToken(input.session.accessToken);
    if (sid) {
      const rows = store.sessions.filter((s) => s.supabaseSessionId === sid);
      // A JWT session_id can match more than one device row (cookie-less list
      // calls used to insert extras). Revoke only when every matching row ended.
      if (rows.length > 0 && rows.every((s) => s.ended)) {
        return yield* Effect.fail(new Error("Device session ended"));
      }
    }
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
    readonly sessions: ConsoleSessionSnapshotRow[];
    readonly currentId: string;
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
      currentId: snap.currentId,
      source: "live" as const,
    };
  });

const revokeOthersAtSupabase = (session: ManagedSession, req: Request, env?: NodeJS.ProcessEnv) => {
  const refresh = readCookieValue(req.headers.get("cookie"), REFRESH_TOKEN_COOKIE) ?? undefined;
  return revokeOtherSupabaseSessionsEffect({
    accessToken: session.accessToken,
    refreshToken: refresh,
    env,
  });
};

export const endOtherConsoleSessionsEffect = (input: {
  readonly session: ManagedSession;
  readonly req: Request;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly ended: number;
    readonly signedIn: boolean;
    readonly sessions: ConsoleSessionSnapshotRow[];
    readonly currentId: string;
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
    // Server-side refresh-token revoke for every other Supabase session.
    yield* revokeOthersAtSupabase(input.session, input.req, input.env);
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
      currentId: snap.currentId,
      source: "live" as const,
    };
  });

/**
 * End one device session from Profile.
 * Ending the current device is refused (use Sign out). Ending any other device
 * also ends all other remotes: GoTrue only exposes logout scope=others, not
 * per-session revoke — keep the store consistent with revoked refresh tokens.
 */
export const endSingleConsoleSessionEffect = (input: {
  readonly session: ManagedSession;
  readonly req: Request;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<
  {
    readonly ok: true;
    readonly ended: boolean;
    readonly endedCount: number;
    readonly signedIn: boolean;
    readonly sessions: ConsoleSessionSnapshotRow[];
    readonly currentId: string;
    readonly source: "live";
  },
  Error
> =>
  Effect.gen(function* () {
    const { store, path, currentId } = yield* loadOrInitConsoleSessionsEffect({
      session: input.session,
      req: input.req,
      env: input.env,
    });
    const target = store.sessions.find((s) => s.id === input.sessionId);
    if (!target || target.ended) {
      const snap = snapshot(store, currentId);
      return {
        ok: true as const,
        ended: false,
        endedCount: 0,
        signedIn: snap.signedIn,
        sessions: snap.sessions,
        currentId: snap.currentId,
        source: "live" as const,
      };
    }
    if (target.id === currentId) {
      return yield* Effect.fail(new Error("Cannot end the current device session — use Sign out"));
    }

    let endedCount = 0;
    const focusDevice = target.device;
    for (const s of store.sessions) {
      if (s.ended || s.id === currentId) continue;
      s.ended = true;
      endedCount += 1;
    }

    yield* revokeOthersAtSupabase(input.session, input.req, input.env);
    yield* appendManagedAuditRuntimeEffect({
      orgId: input.session.orgId,
      actor: input.session.displayName || input.session.email,
      action: "session.end",
      outcome:
        endedCount > 1
          ? `Signed out device: ${focusDevice} (and ${endedCount - 1} other session${
              endedCount - 1 === 1 ? "" : "s"
            })`
          : `Signed out device: ${focusDevice}`,
      tone: "warn",
    });
    yield* Effect.tryPromise({
      try: () => writeStore(path, store),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const snap = snapshot(store, currentId);
    return {
      ok: true as const,
      ended: endedCount > 0,
      endedCount,
      signedIn: snap.signedIn,
      sessions: snap.sessions,
      currentId: snap.currentId,
      source: "live" as const,
    };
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
