/**
 * Lightweight, Postgres-allowlisted per-session approval and open/closed
 * metadata store for hosted T42d preview browsers.
 *
 * Stored at `Dashboard/agent-chat-previews/<sessionId>.json`.
 * NEVER stores preview frames, screenshots, cookies, or page HTML — only
 * single-use approval state and open/closed lifecycle metadata so multiple
 * console servers share authorization consistently.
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

export type HostedPreviewRecord = {
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly approval: HostedPreviewApprovalRecord | null;
  readonly openedByUserId: string | null;
  readonly open: boolean;
  readonly previewId: string | null;
  readonly devServerRunning: boolean;
  readonly closedReason: string | null;
  readonly lastActivityAt: string;
  readonly updatedAt: string;
};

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

function parseHostedPreviewRecord(raw: Record<string, unknown> | null): HostedPreviewRecord | null {
  if (!raw || raw.kind !== AGENT_CHAT_PREVIEW_STATE_KIND || raw.version !== 1) return null;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
  const runnerId = typeof raw.runnerId === "string" ? raw.runnerId.trim() : "";
  const ownerUserId = typeof raw.ownerUserId === "string" ? raw.ownerUserId.trim() : "";
  if (!sessionId || !runnerId || !ownerUserId) return null;
  const nowIso = new Date().toISOString();
  return {
    sessionId,
    runnerId,
    ownerUserId,
    approval: parseApproval(raw.approval),
    openedByUserId:
      typeof raw.openedByUserId === "string" && raw.openedByUserId.trim()
        ? raw.openedByUserId.trim()
        : null,
    open: raw.open === true,
    previewId:
      typeof raw.previewId === "string" && raw.previewId.trim() ? raw.previewId.trim() : null,
    devServerRunning: raw.devServerRunning === true,
    closedReason:
      typeof raw.closedReason === "string" && raw.closedReason.trim()
        ? raw.closedReason.trim().slice(0, 300)
        : null,
    lastActivityAt: typeof raw.lastActivityAt === "string" ? raw.lastActivityAt : nowIso,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso,
  };
}

function serializeHostedPreviewRecord(record: HostedPreviewRecord): Record<string, unknown> {
  return {
    version: 1,
    kind: AGENT_CHAT_PREVIEW_STATE_KIND,
    sessionId: record.sessionId,
    runnerId: record.runnerId,
    ownerUserId: record.ownerUserId,
    approval: record.approval,
    openedByUserId: record.openedByUserId,
    open: record.open,
    previewId: record.previewId,
    devServerRunning: record.devServerRunning,
    closedReason: record.closedReason,
    lastActivityAt: record.lastActivityAt,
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

export const saveHostedPreviewApprovalEffect = (input: {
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
              approval: {
                state: input.decision,
                actorUserId: input.actorUserId,
                expiresAt: input.expiresAt,
              },
              openedByUserId:
                input.decision === "reject-once" ? null : (existing?.openedByUserId ?? null),
              open: input.decision === "reject-once" ? false : (existing?.open ?? false),
              previewId: input.decision === "reject-once" ? null : (existing?.previewId ?? null),
              devServerRunning:
                input.decision === "reject-once" ? false : (existing?.devServerRunning ?? false),
              closedReason:
                input.decision === "reject-once"
                  ? "Preview rejected."
                  : (existing?.closedReason ?? null),
              lastActivityAt: nowIso,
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
 * Mark preview open and atomically CONSUME single-use `"allow-once"` approval so
 * closing and reopening always requires a fresh approval.
 */
export const recordHostedPreviewOpenEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly runnerId: string;
  readonly ownerUserId: string;
  readonly openedByUserId: string;
  readonly previewId: string | null;
  readonly devServerRunning?: boolean;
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
              // Consume single-use allow-once approval upon open.
              approval: null,
              openedByUserId: input.openedByUserId,
              open: true,
              previewId: input.previewId ?? existing?.previewId ?? null,
              devServerRunning: input.devServerRunning ?? existing?.devServerRunning ?? false,
              closedReason: null,
              lastActivityAt: nowIso,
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
  readonly devServerRunning?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord | null, Error> =>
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
            if (!existing) return current ?? {};
            const next: HostedPreviewRecord = {
              ...existing,
              devServerRunning: input.devServerRunning ?? existing.devServerRunning,
              lastActivityAt: nowIso,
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
  readonly previewId?: string | null;
  readonly reason?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<HostedPreviewRecord | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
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
            if (input.previewId && existing.previewId && existing.previewId !== input.previewId) {
              saved = existing;
              return serializeHostedPreviewRecord(existing);
            }
            const next: HostedPreviewRecord = {
              ...existing,
              approval: null,
              openedByUserId: null,
              open: false,
              previewId: null,
              devServerRunning: false,
              closedReason: input.reason?.trim()
                ? input.reason.trim().slice(0, 300)
                : "Preview closed.",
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
