/**
 * Agent Chat guest links — scoped, expiring, read-only views of a thread.
 *
 * This is a governance artifact, not a public edit link. Cleartext tokens are
 * returned once at creation and never persisted. Stored rows keep a SHA-256 hash.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import type { DocumentDataPolicy } from "clawql-core/data-policy";
import { Effect } from "effect";

import {
  appendManagedAuditChainEntryEffect,
  type AuditActionName,
} from "@/lib/managed/live/audit-chain";
import { assertCanAccessAgentChatSessionEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import { loadManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import { redactTextForExternalShare } from "@/lib/managed/live/document-external-share";
import { clockTime } from "@/lib/managed/live/impersonation";
import {
  appendAgentChatActivity,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatActivity,
  type AgentChatMessage,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export const AGENT_CHAT_GUEST_LINK_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const AGENT_CHAT_GUEST_LINK_MIN_TTL_MS = 60 * 1000;
export const AGENT_CHAT_GUEST_LINK_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export type AgentChatGuestLinkStatus = "active" | "expired" | "revoked";

export type AgentChatGuestLinkRecord = {
  readonly linkId: string;
  readonly orgId: string;
  readonly sessionId: string;
  /** SHA-256 hex of the cleartext token — never store cleartext. */
  readonly tokenHash: string;
  readonly createdByUserId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly scope: "read";
  revokedAt: string | null;
  revokedByUserId: string | null;
};

export type AgentChatGuestLinkPublic = {
  readonly linkId: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly scope: "read";
  readonly status: AgentChatGuestLinkStatus;
  readonly revokedAt: string | null;
};

export type AgentChatGuestDecision = {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
  readonly at: string;
  readonly outcome: "allowed" | "parked" | "blocked" | "allow-once" | "reject-once";
  readonly ruleId: string | null;
  readonly decidedBy: string | null;
};

export type AgentChatGuestView = {
  readonly scope: "read";
  readonly readOnly: true;
  readonly expiresAt: string;
  readonly title: string;
  readonly status: AgentChatSession["status"];
  readonly providerLabel: string | null;
  readonly modelId: string | null;
  readonly codingAgent: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: readonly Pick<AgentChatMessage, "id" | "role" | "text" | "at">[];
  readonly decisions: readonly AgentChatGuestDecision[];
  readonly pendingDecision: {
    readonly prompt: string;
    readonly createdAt: string;
  } | null;
};

type GuestLinksFile = {
  version: 1;
  links: Record<string, AgentChatGuestLinkRecord>;
};

export class AgentChatGuestLinkError extends Error {
  readonly _tag = "AgentChatGuestLinkError" as const;
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "AgentChatGuestLinkError";
    this.status = status;
  }
}

function emptyFile(): GuestLinksFile {
  return { version: 1, links: {} };
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

export function hashAgentChatGuestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function agentChatGuestTokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

export function mintAgentChatGuestToken(): string {
  return randomBytes(32).toString("base64url");
}

export function resolveAgentChatGuestLinkPathEffect(input: {
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> {
  return resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-chat-guest-links.json"],
    env: input.env,
  }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
}

function parseGuestLinksFile(raw: unknown): GuestLinksFile {
  if (!raw || typeof raw !== "object") return emptyFile();
  const row = raw as { version?: unknown; links?: unknown };
  if (!row.links || typeof row.links !== "object") return emptyFile();
  const links: Record<string, AgentChatGuestLinkRecord> = {};
  for (const [id, value] of Object.entries(row.links as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    if (
      typeof item.linkId !== "string" ||
      typeof item.orgId !== "string" ||
      typeof item.sessionId !== "string" ||
      typeof item.tokenHash !== "string" ||
      typeof item.expiresAt !== "string"
    ) {
      continue;
    }
    links[id] = {
      linkId: item.linkId,
      orgId: item.orgId,
      sessionId: item.sessionId,
      tokenHash: item.tokenHash,
      createdByUserId: typeof item.createdByUserId === "string" ? item.createdByUserId : "",
      createdAt: typeof item.createdAt === "string" ? item.createdAt : item.expiresAt,
      expiresAt: item.expiresAt,
      scope: "read",
      revokedAt: typeof item.revokedAt === "string" ? item.revokedAt : null,
      revokedByUserId: typeof item.revokedByUserId === "string" ? item.revokedByUserId : null,
    };
  }
  return { version: 1, links };
}

async function readGuestLinks(
  path: string,
  env: NodeJS.ProcessEnv | undefined
): Promise<GuestLinksFile> {
  const parsed = await readJsonObjectFile(path, env);
  if (!parsed) return emptyFile();
  return parseGuestLinksFile(parsed);
}

function guestLinkStatus(record: AgentChatGuestLinkRecord, now: Date): AgentChatGuestLinkStatus {
  if (record.revokedAt) return "revoked";
  if (Date.parse(record.expiresAt) <= now.getTime()) return "expired";
  return "active";
}

export function publicAgentChatGuestLink(
  record: AgentChatGuestLinkRecord,
  now: Date = new Date()
): AgentChatGuestLinkPublic {
  return {
    linkId: record.linkId,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    scope: "read",
    status: guestLinkStatus(record, now),
    revokedAt: record.revokedAt,
  };
}

export function parseAgentChatGuestExpiry(input: {
  readonly expiresAt?: string | null;
  readonly ttlMs?: number | null;
  readonly now?: Date;
}): string {
  const now = input.now ?? new Date();
  let expires: Date;
  if (typeof input.expiresAt === "string" && input.expiresAt.trim()) {
    const parsed = Date.parse(input.expiresAt.trim());
    if (!Number.isFinite(parsed)) {
      throw new AgentChatGuestLinkError("expiresAt must be an ISO timestamp");
    }
    expires = new Date(parsed);
  } else if (typeof input.ttlMs === "number" && Number.isFinite(input.ttlMs)) {
    expires = new Date(now.getTime() + input.ttlMs);
  } else {
    expires = new Date(now.getTime() + AGENT_CHAT_GUEST_LINK_DEFAULT_TTL_MS);
  }
  const ttl = expires.getTime() - now.getTime();
  if (ttl < AGENT_CHAT_GUEST_LINK_MIN_TTL_MS) {
    throw new AgentChatGuestLinkError("Guest link expiry must be at least one minute from now");
  }
  if (ttl > AGENT_CHAT_GUEST_LINK_MAX_TTL_MS) {
    throw new AgentChatGuestLinkError("Guest link expiry cannot exceed 7 days");
  }
  return expires.toISOString();
}

function recordedDecisions(
  session: AgentChatSession,
  policy?: DocumentDataPolicy,
  threadLocalOnly = false
): AgentChatGuestDecision[] {
  const decisions: AgentChatGuestDecision[] = [];
  for (const row of session.activity ?? []) {
    if (!row.policyDecision) continue;
    decisions.push(decisionFromActivity(row, policy, threadLocalOnly));
  }
  if (session.lastPermissionDecision) {
    const last = session.lastPermissionDecision;
    decisions.push({
      id: last.id,
      title: last.decision === "allow-once" ? "Allowed once" : "Rejected",
      detail: last.decidedBy ? `Decided by ${last.decidedBy}` : "Recorded permission decision",
      at: last.decidedAt,
      outcome: last.decision,
      ruleId: null,
      decidedBy: last.decidedBy,
    });
  }
  return decisions;
}

const GUEST_PATH_RE =
  /(?:file:\/\/)?(?:\/(?:Users|home|tmp|var|opt|private|workspace)\/[^\s"'`]+|agent-workspaces\/[^\s"'`]+)/g;
const GUEST_CLONE_URL_RE = /https?:\/\/[^\s"'`]*@[^\s"'`]+|https?:\/\/[^\s"'`]*\.git\b/gi;

/** Shared guest-visible secret patterns. Tests cover each entry. */
export const GUEST_SECRET_REDACTIONS: ReadonlyArray<{
  readonly id: string;
  readonly source: string;
  readonly flags: string;
  readonly replacement: string;
}> = [
  {
    id: "private-key",
    source: "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
    flags: "g",
    replacement: "[private key omitted]",
  },
  {
    id: "bearer",
    source: "\\bBearer\\s+[A-Za-z0-9._~+/=-]+",
    flags: "gi",
    replacement: "[token omitted]",
  },
  {
    id: "sk",
    source: "\\bsk-[A-Za-z0-9_-]{8,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "sk_live",
    source: "\\bsk_live_[A-Za-z0-9]+\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "ghp",
    source: "\\bghp_[A-Za-z0-9]{20,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "gho",
    source: "\\bgho_[A-Za-z0-9]{20,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "github_pat",
    source: "\\bgithub_pat_[A-Za-z0-9_]+\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "akia",
    source: "\\bAKIA[0-9A-Z]{16}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "slack",
    source: "\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "cqk",
    source: "\\bcqk_[A-Za-z0-9_-]+\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "clpair",
    source: "\\bclpair_[^\\s\"'`]+",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "clrnr",
    source: "\\bclrnr_[^\\s\"'`]+",
    flags: "g",
    replacement: "[API key omitted]",
  },
  {
    id: "aiza",
    source: "\\bAIza[0-9A-Za-z_-]{20,}\\b",
    flags: "g",
    replacement: "[API key omitted]",
  },
];

/** Drop absolute workspace paths, clone URLs, secrets, and withheld document text. */
export function redactAgentChatGuestText(
  text: string,
  policy?: DocumentDataPolicy,
  threadLocalOnly = false
): string {
  let next = redactTextForExternalShare(text, policy, threadLocalOnly);
  next = next
    .replace(GUEST_CLONE_URL_RE, "[clone URL omitted]")
    .replace(GUEST_PATH_RE, "[path omitted]");
  for (const row of GUEST_SECRET_REDACTIONS) {
    next = next.replace(new RegExp(row.source, row.flags), row.replacement);
  }
  return next;
}

function decisionFromActivity(
  row: AgentChatActivity,
  policy?: DocumentDataPolicy,
  threadLocalOnly = false
): AgentChatGuestDecision {
  return {
    id: row.id,
    title: redactAgentChatGuestText(row.title, policy, threadLocalOnly),
    detail: redactAgentChatGuestText(row.detail, policy, threadLocalOnly),
    at: row.at,
    outcome: row.policyDecision?.outcome ?? "parked",
    ruleId: row.policyDecision?.ruleId ?? null,
    decidedBy: null,
  };
}

/** Strip workspace, clone URLs, command output, pending argument JSON, and visual captures. */
export function toAgentChatGuestView(
  session: AgentChatSession,
  expiresAt: string,
  policy?: DocumentDataPolicy
): AgentChatGuestView {
  const threadLocalOnly = session.localOnly === true;
  return {
    scope: "read",
    readOnly: true,
    expiresAt,
    title: redactAgentChatGuestText(session.title, policy, threadLocalOnly),
    status: session.status,
    providerLabel: session.providerLabel,
    modelId: session.modelId,
    codingAgent: session.codingAgent,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messages: session.messages.map((message) => ({
      id: message.id,
      role: message.role,
      text: redactAgentChatGuestText(message.text, policy, threadLocalOnly),
      at: message.at,
    })),
    decisions: recordedDecisions(session, policy, threadLocalOnly),
    pendingDecision: session.pendingPermission
      ? {
          prompt: redactAgentChatGuestText(
            session.pendingPermission.prompt,
            policy,
            threadLocalOnly
          ),
          createdAt: session.pendingPermission.createdAt,
        }
      : null,
  };
}

export function guestViewContainsSecrets(
  view: AgentChatGuestView,
  secrets: readonly string[]
): boolean {
  const blob = JSON.stringify(view);
  return secrets.some((secret) => secret.length > 0 && blob.includes(secret));
}

const INVALID_GUEST_LINK = "Guest link is not valid";

function findLinkByTokenHash(
  file: GuestLinksFile,
  tokenHash: string
): AgentChatGuestLinkRecord | null {
  for (const record of Object.values(file.links)) {
    if (agentChatGuestTokensEqual(record.tokenHash, tokenHash)) return record;
  }
  return null;
}

const sealGuestLinkAuditEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly action: AuditActionName;
  readonly outcome: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string | null, never> =>
  appendManagedAuditChainEntryEffect({
    entry: {
      id: `aud_${randomBytes(8).toString("hex")}`,
      orgId: input.orgId,
      time: clockTime(),
      actor: input.actor,
      action: input.action,
      outcome: input.outcome,
      tone: "ok",
    },
    env: input.env,
  }).pipe(
    Effect.map((row) => row.id),
    Effect.catch(() => Effect.succeed(null))
  );

export const listAgentChatGuestLinksEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<readonly AgentChatGuestLinkPublic[], Error> =>
  Effect.gen(function* () {
    const path = yield* resolveAgentChatGuestLinkPathEffect(input);
    const file = yield* Effect.tryPromise({
      try: () => readGuestLinks(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const now = input.now ?? new Date();
    return Object.values(file.links)
      .filter((record) => record.orgId === input.orgId && record.sessionId === input.sessionId)
      .map((record) => publicAgentChatGuestLink(record, now))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

const PRIVATE_GUEST_LINK_REFUSED =
  "This thread used a private note or document, so it cannot be shared by guest link.";

const refuseGuestLinkIfPrivateNoteUsed = (input: {
  readonly session: AgentChatSession;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (input.session.usedPrivateNote === true) {
      return yield* Effect.fail(new AgentChatGuestLinkError(PRIVATE_GUEST_LINK_REFUSED, 403));
    }
    const { resolveDashboardManagedHomeEffect } = yield* Effect.promise(
      () => import("@/lib/managed/org-home")
    );
    const { agentChatThreadUsedPrivateNoteEffect } = yield* Effect.promise(
      () => import("clawql-memory/visibility/private-thread")
    );
    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env: input.env,
    }).pipe(
      Effect.mapError(
        (e) => new AgentChatGuestLinkError(e.detail ?? e.reason ?? PRIVATE_GUEST_LINK_REFUSED, 403)
      )
    );
    const usedPrivate = yield* agentChatThreadUsedPrivateNoteEffect({
      vault,
      sessionId: input.session.id,
      env: input.env,
    }).pipe(Effect.mapError(() => new AgentChatGuestLinkError(PRIVATE_GUEST_LINK_REFUSED, 403)));
    if (usedPrivate) {
      return yield* Effect.fail(new AgentChatGuestLinkError(PRIVATE_GUEST_LINK_REFUSED, 403));
    }
  });

export const createAgentChatGuestLinkEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId: string;
  readonly actor: string;
  readonly isAdmin?: boolean;
  readonly expiresAt?: string | null;
  readonly ttlMs?: number | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<
  { readonly link: AgentChatGuestLinkPublic; readonly token: string; readonly path: string },
  Error
> =>
  Effect.gen(function* () {
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!session || session.deletedAt) {
      return yield* Effect.fail(new AgentChatGuestLinkError("Session not found", 404));
    }
    if (input.isAdmin !== undefined || Boolean(session.createdByUserId?.trim())) {
      yield* assertCanAccessAgentChatSessionEffect({
        session,
        orgId: input.orgId,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        env: input.env,
      }).pipe(Effect.mapError((err) => new AgentChatGuestLinkError(err.message, 403)));
    }
    if (session.localOnly) {
      return yield* Effect.fail(
        new AgentChatGuestLinkError(
          "This thread used local-only document text and cannot be shared by guest link. Start a new thread.",
          403
        )
      );
    }
    yield* refuseGuestLinkIfPrivateNoteUsed({
      session,
      orgId: input.orgId,
      env: input.env,
    });
    const now = input.now ?? new Date();
    let expiresAt: string;
    try {
      expiresAt = parseAgentChatGuestExpiry({
        expiresAt: input.expiresAt,
        ttlMs: input.ttlMs,
        now,
      });
    } catch (error) {
      return yield* Effect.fail(error instanceof Error ? error : new Error(String(error)));
    }

    const token = mintAgentChatGuestToken();
    const tokenHash = hashAgentChatGuestToken(token);
    const createdAt = nowIso(now);
    const record: AgentChatGuestLinkRecord = {
      linkId: newId("agl"),
      orgId: input.orgId,
      sessionId: session.id,
      tokenHash,
      createdByUserId: input.actorUserId,
      createdAt,
      expiresAt,
      scope: "read",
      revokedAt: null,
      revokedByUserId: null,
    };

    const path = yield* resolveAgentChatGuestLinkPathEffect(input);
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const file = parseGuestLinksFile(current);
            file.links[record.linkId] = record;
            return { version: 1, links: file.links };
          },
          input.env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const wormEntryId = yield* sealGuestLinkAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.create_guest_link",
      outcome: `session=${session.id}; link=${record.linkId}; expiresAt=${expiresAt}; scope=read`,
      env: input.env,
    });
    yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === session.id);
        if (!current || current.deletedAt) {
          throw new AgentChatGuestLinkError("Session not found", 404);
        }
        const next = appendAgentChatActivity(
          current,
          "status",
          "Guest link created",
          `Read-only link ${record.linkId} expires ${expiresAt}`,
          { wormEntryId }
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });

    const guestPath = `/agent-chat/guest?org=${encodeURIComponent(input.orgId)}&token=${encodeURIComponent(token)}`;
    return { link: publicAgentChatGuestLink(record, now), token, path: guestPath };
  });

export const revokeAgentChatGuestLinkEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly linkId: string;
  readonly actorUserId: string;
  readonly actor: string;
  readonly isAdmin?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<AgentChatGuestLinkPublic, Error> =>
  Effect.gen(function* () {
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env: input.env,
    });
    if (!session || session.deletedAt) {
      return yield* Effect.fail(new AgentChatGuestLinkError("Session not found", 404));
    }
    if (input.isAdmin !== undefined || Boolean(session.createdByUserId?.trim())) {
      yield* assertCanAccessAgentChatSessionEffect({
        session,
        orgId: input.orgId,
        actorUserId: input.actorUserId,
        isAdmin: input.isAdmin,
        env: input.env,
      }).pipe(Effect.mapError((err) => new AgentChatGuestLinkError(err.message, 403)));
    }
    const now = input.now ?? new Date();
    const path = yield* resolveAgentChatGuestLinkPathEffect(input);
    let revokedRecord: AgentChatGuestLinkRecord | null = null;
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const file = parseGuestLinksFile(current);
            const record = file.links[input.linkId];
            if (!record || record.orgId !== input.orgId || record.sessionId !== input.sessionId) {
              throw new AgentChatGuestLinkError("Guest link not found", 404);
            }
            if (!record.revokedAt) {
              record.revokedAt = nowIso(now);
              record.revokedByUserId = input.actorUserId;
              file.links[input.linkId] = record;
            }
            revokedRecord = record;
            return { version: 1, links: file.links };
          },
          input.env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!revokedRecord) {
      return yield* Effect.fail(new AgentChatGuestLinkError("Guest link not found", 404));
    }
    const revoked: AgentChatGuestLinkRecord = revokedRecord;

    const wormEntryId = yield* sealGuestLinkAuditEffect({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.revoke_guest_link",
      outcome: `session=${session.id}; link=${revoked.linkId}; scope=read`,
      env: input.env,
    });
    yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        const current = sessions.find((row) => row.id === session.id);
        if (!current || current.deletedAt) {
          throw new AgentChatGuestLinkError("Session not found", 404);
        }
        const next = appendAgentChatActivity(
          current,
          "status",
          "Guest link revoked",
          `Read-only link ${revoked.linkId} no longer opens the thread`,
          { wormEntryId }
        );
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    });
    return publicAgentChatGuestLink(revoked, now);
  });

export const readAgentChatGuestViewEffect = (input: {
  readonly orgId: string;
  readonly token: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<AgentChatGuestView, Error> =>
  Effect.gen(function* () {
    const token = input.token.trim();
    const orgId = input.orgId.trim();
    if (!token || !orgId) {
      return yield* Effect.fail(new AgentChatGuestLinkError(INVALID_GUEST_LINK, 404));
    }
    const path = yield* resolveAgentChatGuestLinkPathEffect({
      orgId,
      env: input.env,
    });
    const file = yield* Effect.tryPromise({
      try: () => readGuestLinks(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    const record = findLinkByTokenHash(file, hashAgentChatGuestToken(token));
    const now = input.now ?? new Date();
    if (
      !record ||
      record.orgId !== orgId ||
      record.scope !== "read" ||
      guestLinkStatus(record, now) !== "active"
    ) {
      return yield* Effect.fail(new AgentChatGuestLinkError(INVALID_GUEST_LINK, 404));
    }
    const session = yield* getAgentChatSessionEffect({
      id: record.sessionId,
      orgId,
      env: input.env,
    });
    if (!session || session.deletedAt) {
      return yield* Effect.fail(new AgentChatGuestLinkError(INVALID_GUEST_LINK, 404));
    }
    if (session.localOnly) {
      return yield* Effect.fail(
        new AgentChatGuestLinkError(
          "This thread used local-only document text and cannot be shared by guest link.",
          403
        )
      );
    }
    yield* refuseGuestLinkIfPrivateNoteUsed({
      session,
      orgId,
      env: input.env,
    });
    const policy = yield* loadManagedDocumentDataPolicyEffect({
      orgId,
      env: input.env,
    });
    return toAgentChatGuestView(session, record.expiresAt, policy);
  });

export function refuseAgentChatGuestWrite(): AgentChatGuestLinkError {
  return new AgentChatGuestLinkError("Guest links are read-only", 403);
}
