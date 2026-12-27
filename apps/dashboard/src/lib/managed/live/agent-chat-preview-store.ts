/**
 * Lightweight, Postgres-allowlisted per-session approval and lifecycle
 * metadata store for hosted T42d preview browsers and managed dev servers.
 *
 * Stored at `Dashboard/agent-chat-previews/<sessionId>.json`.
 * - NEVER stores preview frames, screenshots, cookies, or page HTML.
 * - Tracks `browser` and `devServer` as COMPLETELY SEPARATE state objects,
 *   each with its own single-use approval (`browserApproval` vs `devServerApproval`
 *   pinned to SHA-256 `commandHash`) and its own independent 30-minute idle timer.
 * - Tracks `lastFrameRequestedAt` so the runner pauses screenshots after 10s with no watcher.
 */
import {
  deleteJsonObjectFile,
  isSafeAgentSessionId,
  readJsonObjectFile,
  updateJsonObject,
} from "clawql-core";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_PREVIEW_STATE_KIND = "agent-chat-preview";

export type HostedPreviewApprovalRecord = {
  readonly state: "allow-once" | "reject-once";
  readonly actorUserId: string;
  readonly expiresAt: string;
};

export type HostedDevServerApprovalRecord = HostedPreviewApprovalRecord & {
  /** SHA-256 hex digest of the exact org-stored startCommand shown at approval time. */
  readonly commandHash: string;
};

export type HostedPreviewBrowserState = {
  readonly open: boolean;
  readonly openedByUserId: string | null;
  readonly previewId: string | null;
  readonly startedAt: string | null;
  readonly lastActivityAt: string | null;
  readonly idleDeadlineAt: string | null;
  readonly closedReason: string | null;
};

export type HostedPreviewDevServerState = {
  readonly running: boolean;
  readonly startedByUserId: string | null;
  readonly pid: number | null;
  readonly port: number | null;
  readonly commandHash: string | null;
  readonly startedAt: string | null;
  readonly lastActivityAt: string | null;
  readonly idleDeadlineAt: string | null;
  readonly closedReason: string | null;
};

export type HostedPreviewRecord = {
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly browserApproval: HostedPreviewApprovalRecord | null;
  readonly devServerApproval: HostedDevServerApprovalRecord | null;
  readonly browser: HostedPreviewBrowserState;
  readonly devServer: HostedPreviewDevServerState;
  readonly lastFrameRequestedAt: string | null;
  readonly updatedAt: string;
};

function emptyBrowserState(closedReason: string | null = null): HostedPreviewBrowserState {
  return {
    open: false,
    openedByUserId: null,
    previewId: null,
    startedAt: null,
    lastActivityAt: null,
    idleDeadlineAt: null,
    closedReason,
  };
}

function emptyDevServerState(closedReason: string | null = null): HostedPreviewDevServerState {
  return {
    running: false,
    startedByUserId: null,
    pid: null,
    port: null,
    commandHash: null,
    startedAt: null,
    lastActivityAt: null,
    idleDeadlineAt: null,
    closedReason,
  };
}

function assertSafeSessionId(sessionId: string): string {
  const id = sessionId.trim();
  if (!id || !isSafeAgentSessionId(id)) {
    throw new Error(`Invalid Agent Chat session id: ${id || "(empty)"}`);
  }
  return id;
}

const previewStatePathEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const id = yield* Effect.try({
      try: () => assertSafeSessionId(input.sessionId),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-chat-previews", `${id}.json`],
      env: input.env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason)));
  });

function parseApproval(raw: unknown): HostedPreviewApprovalRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const state = row.state;
  if (state !== "allow-once" && state !== "reject-once") return null;
  const actorUserId = typeof row.actorUserId === "string" ? row.actorUserId.trim() : "";
  const expiresAt = typeof row.expiresAt === "string" ? row.expiresAt.trim() : "";
  if (!actorUserId || !expiresAt) return null;
  return { state, actorUserId, expiresAt };
}

function parseDevServerApproval(raw: unknown): HostedDevServerApprovalRecord | null {
  const base = parseApproval(raw);
  if (!base) return null;
  const row = raw as Record<string, unknown>;
  const commandHash =
    typeof row.commandHash === "string" ? row.commandHash.trim().toLowerCase() : "";
  if (!commandHash) return null;
  return { ...base, commandHash };
}

function optStr(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function parseBrowserState(raw: unknown): HostedPreviewBrowserState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyBrowserState();
  const row = raw as Record<string, unknown>;
  return {
    open: row.open === true,
    openedByUserId: optStr(row.openedByUserId),
    previewId: optStr(row.previewId),
    startedAt: optStr(row.startedAt),
    lastActivityAt: optStr(row.lastActivityAt),
    idleDeadlineAt: optStr(row.idleDeadlineAt),
    closedReason: optStr(row.closedReason)?.slice(0, 300) ?? null,
  };
}

function parseDevServerState(raw: unknown): HostedPreviewDevServerState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyDevServerState();
  const row = raw as Record<string, unknown>;
  return {
    running: row.running === true,
    startedByUserId: optStr(row.startedByUserId),
    pid: typeof row.pid === "number" && Number.isFinite(row.pid) ? row.pid : null,
    port: typeof row.port === "number" && Number.isFinite(row.port) ? row.port : null,
    commandHash: optStr(row.commandHash)?.toLowerCase() ?? null,
    startedAt: optStr(row.startedAt),
    lastActivityAt: optStr(row.lastActivityAt),
    idleDeadlineAt: optStr(row.idleDeadlineAt),
    closedReason: optStr(row.closedReason)?.slice(0, 300) ?? null,
  };
}

function parseHostedPreviewRecord(raw: Record<string, unknown> | null): HostedPreviewRecord | null {
  if (!raw || raw.kind !== AGENT_CHAT_PREVIEW_STATE_KIND || raw.version !== 1) return null;
  const sessionId = optStr(raw.sessionId);
  const runnerId = optStr(raw.runnerId);
  const ownerUserId = optStr(raw.ownerUserId);
  if (!sessionId || !runnerId || !ownerUserId) return null;
  const nowIso = new Date().toISOString();
  return {
    sessionId,
    runnerId,
    ownerUserId,
    browserApproval: parseApproval(raw.browserApproval ?? raw.approval),
    devServerApproval: parseDevServerApproval(raw.devServerApproval),
    browser: parseBrowserState(raw.browser),
    devServer: parseDevServerState(raw.devServer),
    lastFrameRequestedAt: optStr(raw.lastFrameRequestedAt),
    updatedAt: optStr(raw.updatedAt) ?? nowIso,
  };
}

function serializeHostedPreviewRecord(record: HostedPreviewRecord): Record<string, unknown> {
  return {
    version: 1,
    kind: AGENT_CHAT_PREVIEW_STATE_KIND,
    sessionId: record.sessionId,
    runnerId: record.runnerId,
    ownerUserId: record.ownerUserId,
    browserApproval: record.browserApproval,
    devServerApproval: record.devServerApproval,
    browser: record.browser,
    devServer: record.devServer,
    lastFrameRequestedAt: record.lastFrameRequestedAt,
    updatedAt: record.updatedAt,
  };
}

export const readHostedPreviewStateEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<HostedPreviewRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* previewStatePathEffect({ ...input, env });
    const raw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return parseHostedPreviewRecord(raw);
  });

export const saveHostedPreviewBrowserApprovalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly actorUserId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly expiresAt: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowIso = (input.now ?? new Date()).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let saved: HostedPreviewRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            const next: HostedPreviewRecord = {
              sessionId: input.sessionId,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              browserApproval: {
                state: input.decision,
                actorUserId: input.actorUserId,
                expiresAt: input.expiresAt,
              },
              devServerApproval: existing?.devServerApproval ?? null,
              browser:
                input.decision === "reject-once"
                  ? emptyBrowserState("Preview browser rejected.")
                  : (existing?.browser ?? emptyBrowserState()),
              devServer: existing?.devServer ?? emptyDevServerState(),
              lastFrameRequestedAt: existing?.lastFrameRequestedAt ?? null,
              updatedAt: nowIso,
            };
            saved = next;
            return serializeHostedPreviewRecord(next);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return saved!;
  });

export const saveHostedPreviewDevServerApprovalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly actorUserId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly commandHash: string;
  readonly expiresAt: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const nowIso = (input.now ?? new Date()).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let saved: HostedPreviewRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            const next: HostedPreviewRecord = {
              sessionId: input.sessionId,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              browserApproval: existing?.browserApproval ?? null,
              devServerApproval: {
                state: input.decision,
                actorUserId: input.actorUserId,
                expiresAt: input.expiresAt,
                commandHash: input.commandHash.trim().toLowerCase(),
              },
              browser: existing?.browser ?? emptyBrowserState(),
              devServer:
                input.decision === "reject-once"
                  ? emptyDevServerState("Dev server rejected.")
                  : (existing?.devServer ?? emptyDevServerState()),
              lastFrameRequestedAt: existing?.lastFrameRequestedAt ?? null,
              updatedAt: nowIso,
            };
            saved = next;
            return serializeHostedPreviewRecord(next);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return saved!;
  });

export const clearHostedPreviewDevServerApprovalEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* previewStatePathEffect({ ...input, env });
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            if (!existing) return current ?? {};
            return serializeHostedPreviewRecord({
              ...existing,
              devServerApproval: null,
              updatedAt: new Date().toISOString(),
            });
          },
          env
        ).then(() => undefined),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Atomically consume single-use `browserApproval` BEFORE dispatching `preview.start`
 * to the runner so a timed-out or failed start can NEVER replay the approval grant.
 * Also marks `browser.open = true` with `previewId: null` so the runner's initial
 * frame push is accepted while `preview.start` is in flight; caller rolls back on failure.
 */
export const consumeHostedPreviewBrowserApprovalForStartEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly actorUserId: string;
  readonly idleTimeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<{ readonly ok: true; readonly alreadyOpen: boolean } | { readonly ok: false }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const idleDeadlineAt = new Date(nowMs + input.idleTimeoutMs).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let outcome: { readonly ok: true; readonly alreadyOpen: boolean } | { readonly ok: false } = {
      ok: false,
    };
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            if (!existing) {
              outcome = { ok: false };
              return current ?? {};
            }
            if (existing.browser.open && existing.browser.openedByUserId === input.actorUserId) {
              outcome = { ok: true, alreadyOpen: true };
              return serializeHostedPreviewRecord({
                ...existing,
                browser: {
                  ...existing.browser,
                  lastActivityAt: nowIso,
                  idleDeadlineAt,
                },
                lastFrameRequestedAt: nowIso,
                updatedAt: nowIso,
              });
            }
            const approval = existing.browserApproval;
            const expMs = approval ? Date.parse(approval.expiresAt) : NaN;
            if (
              !approval ||
              approval.actorUserId !== input.actorUserId ||
              approval.state !== "allow-once" ||
              !Number.isFinite(expMs) ||
              expMs <= nowMs
            ) {
              outcome = { ok: false };
              return serializeHostedPreviewRecord(existing);
            }
            outcome = { ok: true, alreadyOpen: false };
            return serializeHostedPreviewRecord({
              ...existing,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              // Consume single-use grant BEFORE dispatching preview.start!
              browserApproval: null,
              browser: {
                open: true,
                openedByUserId: input.actorUserId,
                previewId: null,
                startedAt: nowIso,
                lastActivityAt: nowIso,
                idleDeadlineAt,
                closedReason: null,
              },
              lastFrameRequestedAt: nowIso,
              updatedAt: nowIso,
            });
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return outcome;
  });

/**
 * Atomically consume single-use `devServerApproval` (verifying pinned `commandHash`)
 * BEFORE dispatching `preview.dev_server.start` to the runner so a timed-out or failed
 * start can NEVER replay the approval grant.
 */
export const consumeHostedPreviewDevServerApprovalForStartEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly expectedCommandHash: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<
  | { readonly ok: true; readonly commandHash: string }
  | { readonly ok: false; readonly reason: "approval_required" | "command_changed" },
  Error
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const expectedHash = input.expectedCommandHash.trim().toLowerCase();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let outcome:
      | { readonly ok: true; readonly commandHash: string }
      | { readonly ok: false; readonly reason: "approval_required" | "command_changed" } = {
      ok: false,
      reason: "approval_required",
    };
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            if (!existing) {
              outcome = { ok: false, reason: "approval_required" };
              return current ?? {};
            }
            const approval = existing.devServerApproval;
            const expMs = approval ? Date.parse(approval.expiresAt) : NaN;
            if (
              !approval ||
              approval.actorUserId !== input.actorUserId ||
              approval.state !== "allow-once" ||
              !Number.isFinite(expMs) ||
              expMs <= nowMs
            ) {
              outcome = { ok: false, reason: "approval_required" };
              return serializeHostedPreviewRecord(existing);
            }
            if (!expectedHash || approval.commandHash !== expectedHash) {
              outcome = { ok: false, reason: "command_changed" };
              return serializeHostedPreviewRecord({
                ...existing,
                devServerApproval: null,
                updatedAt: nowIso,
              });
            }
            outcome = { ok: true, commandHash: approval.commandHash };
            return serializeHostedPreviewRecord({
              ...existing,
              // Consume single-use grant BEFORE dispatching preview.dev_server.start!
              devServerApproval: null,
              updatedAt: nowIso,
            });
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return outcome;
  });

/**
 * Mark preview browser open and atomically CONSUME single-use `browserApproval`
 * without touching `devServer` or `devServerApproval`.
 */
export const recordHostedPreviewBrowserOpenEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly openedByUserId: string;
  readonly previewId: string | null;
  readonly idleTimeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const idleDeadlineAt = new Date(now.getTime() + input.idleTimeoutMs).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let saved: HostedPreviewRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            const next: HostedPreviewRecord = {
              sessionId: input.sessionId,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              browserApproval: null,
              devServerApproval: existing?.devServerApproval ?? null,
              browser: {
                open: true,
                openedByUserId: input.openedByUserId,
                previewId: input.previewId ?? existing?.browser.previewId ?? null,
                startedAt: existing?.browser.open ? existing.browser.startedAt : nowIso,
                lastActivityAt: nowIso,
                idleDeadlineAt,
                closedReason: null,
              },
              devServer: existing?.devServer ?? emptyDevServerState(),
              lastFrameRequestedAt: nowIso,
              updatedAt: nowIso,
            };
            saved = next;
            return serializeHostedPreviewRecord(next);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return saved!;
  });

/**
 * Mark managed dev server running and atomically CONSUME single-use `devServerApproval`
 * without touching `browser` or `browserApproval`.
 */
export const recordHostedPreviewDevServerStartEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly startedByUserId: string;
  readonly pid: number | null;
  readonly port: number | null;
  readonly commandHash: string;
  readonly idleTimeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const idleDeadlineAt = new Date(now.getTime() + input.idleTimeoutMs).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let saved: HostedPreviewRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            const next: HostedPreviewRecord = {
              sessionId: input.sessionId,
              runnerId: input.runnerId,
              ownerUserId: input.ownerUserId,
              browserApproval: existing?.browserApproval ?? null,
              devServerApproval: null,
              browser: existing?.browser ?? emptyBrowserState(),
              devServer: {
                running: true,
                startedByUserId: input.startedByUserId,
                pid: input.pid,
                port: input.port,
                commandHash: input.commandHash.trim().toLowerCase(),
                startedAt: nowIso,
                lastActivityAt: nowIso,
                idleDeadlineAt,
                closedReason: null,
              },
              lastFrameRequestedAt: existing?.lastFrameRequestedAt ?? null,
              updatedAt: nowIso,
            };
            saved = next;
            return serializeHostedPreviewRecord(next);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return saved!;
  });

export const touchHostedPreviewActivityEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly touchBrowser?: boolean;
  readonly touchDevServer?: boolean;
  readonly touchWatcher?: boolean;
  readonly idleTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const idleMs = input.idleTimeoutMs ?? 30 * 60 * 1000;
    const nextDeadline = new Date(now.getTime() + idleMs).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    let saved: HostedPreviewRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            if (!existing) return current ?? {};
            const next: HostedPreviewRecord = {
              ...existing,
              browser:
                input.touchBrowser && existing.browser.open
                  ? {
                      ...existing.browser,
                      lastActivityAt: nowIso,
                      idleDeadlineAt: nextDeadline,
                    }
                  : existing.browser,
              devServer:
                input.touchDevServer && existing.devServer.running
                  ? {
                      ...existing.devServer,
                      lastActivityAt: nowIso,
                      idleDeadlineAt: nextDeadline,
                    }
                  : existing.devServer,
              lastFrameRequestedAt: input.touchWatcher ? nowIso : existing.lastFrameRequestedAt,
              updatedAt: nowIso,
            };
            saved = next;
            return serializeHostedPreviewRecord(next);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return saved;
  });

export const recordHostedPreviewClosedEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly target?: "all" | "browser" | "dev_server";
  readonly previewId?: string | null;
  readonly reason?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const target = input.target ?? "all";
    const nowIso = (input.now ?? new Date()).toISOString();
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    const existingRaw = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!parseHostedPreviewRecord(existingRaw)) return null;
    let saved: HostedPreviewRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const existing = parseHostedPreviewRecord(current);
            if (!existing) return current ?? {};
            const closeBrowser = target === "all" || target === "browser";
            const closeDevServer = target === "all" || target === "dev_server";
            if (
              closeBrowser &&
              !closeDevServer &&
              input.previewId &&
              existing.browser.previewId &&
              existing.browser.previewId !== input.previewId
            ) {
              saved = existing;
              return serializeHostedPreviewRecord(existing);
            }
            const reason = input.reason?.trim()
              ? input.reason.trim().slice(0, 300)
              : "Preview closed.";
            const next: HostedPreviewRecord = {
              ...existing,
              browserApproval: closeBrowser ? null : existing.browserApproval,
              devServerApproval: closeDevServer ? null : existing.devServerApproval,
              browser: closeBrowser ? emptyBrowserState(reason) : existing.browser,
              devServer: closeDevServer ? emptyDevServerState(reason) : existing.devServer,
              lastFrameRequestedAt: closeBrowser ? null : existing.lastFrameRequestedAt,
              updatedAt: nowIso,
            };
            saved = next;
            return serializeHostedPreviewRecord(next);
          },
          env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return saved;
  });

export const deleteHostedPreviewDataEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const path = yield* previewStatePathEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
    });
    yield* Effect.tryPromise({
      try: () => deleteJsonObjectFile(path, env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });
