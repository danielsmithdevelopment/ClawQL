/**
 * Production console session lifecycle (idle / max / end-others / end-one / sign-out).
 * Durable under org-scoped $CLAWQL_HOME — does not require CLAWQL_E2E_HARNESS.
 *
 * Device rows are tracked with a httpOnly cookie + optional JWT `session_id` so
 * ending a session can 401 the next request even before the access JWT expires.
 * Supabase revocation uses logout `scope=others` (GoTrue has no per-session
 * revoke API yet) — ending one other device therefore ends all other devices.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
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

function parseConsoleSessionStore(
  parsed: Record<string, unknown> | null
): ConsoleSessionStore | null {
  if (!parsed) return null;
  const raw = parsed as Partial<ConsoleSessionStore>;
  if (raw.version !== 1 || !Array.isArray(raw.sessions)) return null;
  return {
    version: 1,
    userId: String(raw.userId ?? ""),
    orgId: String(raw.orgId ?? ""),
    idleTimeoutMinutes:
      typeof raw.idleTimeoutMinutes === "number" ? raw.idleTimeoutMinutes : DEFAULT_IDLE_MINUTES,
    maxSessionMinutes:
      typeof raw.maxSessionMinutes === "number" ? raw.maxSessionMinutes : DEFAULT_MAX_MINUTES,
    sessions: raw.sessions.map((s) => ({ ...s })),
  };
}

function emptyConsoleSessionStore(session: {
  readonly userId: string;
  readonly orgId: string;
}): ConsoleSessionStore {
  return {
    version: 1,
    userId: session.userId,
    orgId: session.orgId,
    idleTimeoutMinutes: DEFAULT_IDLE_MINUTES,
    maxSessionMinutes: DEFAULT_MAX_MINUTES,
    sessions: [],
  };
}

async function readStore(
  path: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<ConsoleSessionStore | null> {
  return parseConsoleSessionStore(await readJsonObjectFile(path, env));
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
    const updated = yield* Effect.tryPromise({
      try: async () => {
        let out!: { store: ConsoleSessionStore; currentId: string };
        await updateJsonObject(
          path,
          (parsed) => {
            const base = parseConsoleSessionStore(parsed) ?? emptyConsoleSessionStore(input.session);
            out = ensureCurrentSession(
              base,
              input.req,
              input.returnPath ?? "/home",
              input.session.accessToken
            );
            return out.store as unknown as Record<string, unknown>;
          },
          env
        );
        return out;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { store: updated.store, path, currentId: updated.currentId };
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
      try: () => readStore(path, env),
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
    const env = input.env ?? process.env;
    const path = yield* resolveStorePathEffect({
      orgId: input.session.orgId,
      userId: input.session.userId,
      env,
    });
    const outcome = yield* Effect.tryPromise({
      try: async () => {
        let store!: ConsoleSessionStore;
        let currentId = "";
        let reason: "idle" | "max" | null = null;
        let returnPath = "/home";
        await updateJsonObject(
          path,
          (parsed) => {
            const base = parseConsoleSessionStore(parsed) ?? emptyConsoleSessionStore(input.session);
            const ensured = ensureCurrentSession(
              base,
              input.req,
              "/home",
              input.session.accessToken
            );
            store = ensured.store;
            currentId = ensured.currentId;
            const now = Date.now();
            const idleMs = store.idleTimeoutMinutes * 60_000;
            const maxMs = store.maxSessionMinutes * 60_000;
            reason = null;
            returnPath = "/home";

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
            return store as unknown as Record<string, unknown>;
          },
          env
        );
        return { store, currentId, reason, returnPath };
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    if (outcome.reason === "idle") {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: input.session.orgId,
          actor: input.session.displayName || input.session.email,
          action: "session.idle",
          outcome: "Signed out — idle timeout",
          tone: "warn",
        },
        input.env
      );
    } else if (outcome.reason === "max") {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: input.session.orgId,
          actor: input.session.displayName || input.session.email,
          action: "session.max",
          outcome: "Signed out — max session length",
          tone: "warn",
        },
        input.env
      );
    }

    const snap = snapshot(outcome.store, outcome.currentId);
    return {
      ok: true as const,
      enforced: outcome.reason,
      signedIn: snap.signedIn,
      returnPath: outcome.reason ? outcome.returnPath : snap.returnPath,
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
    const env = input.env ?? process.env;
    const path = yield* resolveStorePathEffect({
      orgId: input.session.orgId,
      userId: input.session.userId,
      env,
    });
    // Server-side refresh-token revoke for every other Supabase session.
    yield* revokeOthersAtSupabase(input.session, input.req, env);
    const outcome = yield* Effect.tryPromise({
      try: async () => {
        let store!: ConsoleSessionStore;
        let currentId = "";
        let ended = 0;
        await updateJsonObject(
          path,
          (parsed) => {
            const base = parseConsoleSessionStore(parsed) ?? emptyConsoleSessionStore(input.session);
            const ensured = ensureCurrentSession(
              base,
              input.req,
              "/home",
              input.session.accessToken
            );
            store = ensured.store;
            currentId = ensured.currentId;
            ended = 0;
            for (const s of store.sessions) {
              if (s.ended || s.id === currentId) continue;
              s.ended = true;
              ended += 1;
            }
            return store as unknown as Record<string, unknown>;
          },
          env
        );
        return { store, currentId, ended };
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "session.end_others",
        outcome:
          outcome.ended > 0
            ? `Signed out everywhere else (${outcome.ended} session${outcome.ended === 1 ? "" : "s"})`
            : "Signed out everywhere else (no other sessions)",
        tone: "warn",
      },
      input.env
    );
    const snap = snapshot(outcome.store, outcome.currentId);
    return {
      ok: true as const,
      ended: outcome.ended,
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
    const env = input.env ?? process.env;
    const { store: initialStore, path, currentId } = yield* loadOrInitConsoleSessionsEffect({
      session: input.session,
      req: input.req,
      env,
    });
    const target = initialStore.sessions.find((s) => s.id === input.sessionId);
    if (!target || target.ended) {
      const snap = snapshot(initialStore, currentId);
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

    const focusDevice = target.device;
    yield* revokeOthersAtSupabase(input.session, input.req, env);
    const outcome = yield* Effect.tryPromise({
      try: async () => {
        let store!: ConsoleSessionStore;
        let endedCount = 0;
        await updateJsonObject(
          path,
          (parsed) => {
            const base = parseConsoleSessionStore(parsed) ?? initialStore;
            store = { ...base, sessions: base.sessions.map((s) => ({ ...s })) };
            endedCount = 0;
            for (const s of store.sessions) {
              if (s.ended || s.id === currentId) continue;
              s.ended = true;
              endedCount += 1;
            }
            return store as unknown as Record<string, unknown>;
          },
          env
        );
        return { store, endedCount };
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    yield* appendManagedAuditRuntimeEffect(
      {
        orgId: input.session.orgId,
        actor: input.session.displayName || input.session.email,
        action: "session.end",
        outcome:
          outcome.endedCount > 1
            ? `Signed out device: ${focusDevice} (and ${outcome.endedCount - 1} other session${
                outcome.endedCount - 1 === 1 ? "" : "s"
              })`
            : `Signed out device: ${focusDevice}`,
        tone: "warn",
      },
      input.env
    );
    const snap = snapshot(outcome.store, currentId);
    return {
      ok: true as const,
      ended: outcome.endedCount > 0,
      endedCount: outcome.endedCount,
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
    const existing = yield* Effect.tryPromise({
      try: () => readStore(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!existing) {
      return { ended: 0 };
    }
    const ended = yield* Effect.tryPromise({
      try: async () => {
        let count = 0;
        await updateJsonObject(
          path,
          (parsed) => {
            count = 0;
            const store = parseConsoleSessionStore(parsed);
            if (!store) {
              return existing as unknown as Record<string, unknown>;
            }
            count = 0;
            for (const s of store.sessions) {
              if (s.ended) continue;
              s.ended = true;
              count += 1;
            }
            return store as unknown as Record<string, unknown>;
          },
          env
        );
        return count;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (ended === 0) {
      return { ended: 0 };
    }
    if (input.audit !== false) {
      yield* appendManagedAuditRuntimeEffect(
        {
          orgId: input.orgId,
          actor: input.actorLabel,
          action: "session.end_all",
          outcome: `Ended ${ended} console session${ended === 1 ? "" : "s"} for removed member`,
          tone: "warn",
        },
        input.env
      );
    }
    return { ended };
  });
