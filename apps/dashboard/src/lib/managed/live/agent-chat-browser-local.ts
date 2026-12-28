/**
 * Hosted Agent Chat cannot reach a private tailnet name. After a browser
 * verify, local turns complete in the joined browser or phone and the reply
 * is journaled here. The hosted server never fetches the node.
 *
 * Pending handoffs live in the org-scoped managed store so a second console
 * server or a restart can still return them to the person who sent the turn.
 */
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import { Effect } from "effect";

import { applyTurnContextToMessages } from "@/lib/managed/live/agent-chat-context-policy";
import { isLoopbackHostname } from "@/lib/managed/local-inference-url";
import { resolveLocalChatBaseUrlEffect } from "@/lib/managed/live/agent-chat-local";
import {
  LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE,
  loadLocalInferenceEffect,
  localInferenceEndpointWasRemoved,
  registeredLocalInferenceUrl,
} from "@/lib/managed/live/local-inference-store";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

export type BrowserLocalCompleteHandoff = {
  readonly url: string;
  readonly model: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
};

type StoredHandoff = BrowserLocalCompleteHandoff & {
  readonly ownerUserId: string;
  readonly expiresAt: string;
  readonly claimedBy?: string;
  readonly claimedAt?: string;
};

type HandoffFile = {
  readonly version: 1;
  readonly handoffs: Record<string, StoredHandoff>;
};

export const BROWSER_LOCAL_HANDOFF_TTL_MS = 10 * 60 * 1000;
/** A crashed tab can lose its claim after this lease so another tab can resume. */
export const BROWSER_LOCAL_CLAIM_LEASE_MS = 5 * 60 * 1000;

const resolveHandoffPathEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId: input.orgId,
    segments: ["Dashboard", "agent-chat-browser-local-handoffs.json"],
    env: input.env,
  }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)));

function parseHandoffFile(parsed: Record<string, unknown> | null): HandoffFile {
  const handoffs: Record<string, StoredHandoff> = {};
  const raw = parsed?.handoffs;
  if (raw && typeof raw === "object") {
    for (const [sessionId, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const row = value as Record<string, unknown>;
      if (typeof row.url !== "string" || typeof row.model !== "string") continue;
      if (typeof row.ownerUserId !== "string" || typeof row.expiresAt !== "string") continue;
      const messages: Array<{ role: "user" | "assistant"; content: string }> = Array.isArray(
        row.messages
      )
        ? row.messages.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const message = item as Record<string, unknown>;
            const role = message.role;
            if (role !== "user" && role !== "assistant") return [];
            if (typeof message.content !== "string") return [];
            return [{ role, content: message.content }];
          })
        : [];
      handoffs[sessionId] = {
        url: row.url,
        model: row.model,
        messages,
        ownerUserId: row.ownerUserId,
        expiresAt: row.expiresAt,
        ...(typeof row.claimedBy === "string" && row.claimedBy.trim()
          ? { claimedBy: row.claimedBy.trim() }
          : {}),
        ...(typeof row.claimedAt === "string" && row.claimedAt.trim()
          ? { claimedAt: row.claimedAt.trim() }
          : {}),
      };
    }
  }
  return { version: 1, handoffs };
}

function serializeHandoffFile(file: HandoffFile): Record<string, unknown> {
  return { version: 1, handoffs: file.handoffs };
}

const updateHandoffFileEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly change: (file: HandoffFile) => HandoffFile;
}): Effect.Effect<HandoffFile, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveHandoffPathEffect(input);
    const next = yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (current) => {
            const file = input.change(parseHandoffFile(current));
            return serializeHandoffFile(file);
          },
          input.env
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return parseHandoffFile(next);
  });

const readHandoffFileEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<HandoffFile, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveHandoffPathEffect(input);
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path, input.env),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return parseHandoffFile(parsed);
  });

function publicHandoff(row: StoredHandoff): BrowserLocalCompleteHandoff {
  return { url: row.url, model: row.model, messages: row.messages };
}

function ownerMatches(row: StoredHandoff, actorUserId: string | null | undefined): boolean {
  const owner = row.ownerUserId.trim();
  const actor = actorUserId?.trim() || "";
  return Boolean(owner && actor && owner === actor);
}

function handoffExpired(row: StoredHandoff, now: Date): boolean {
  return Date.parse(row.expiresAt) <= now.getTime();
}

function claimIsHeldByOther(row: StoredHandoff, claimId: string, now: Date): boolean {
  const heldBy = row.claimedBy?.trim() || "";
  if (!heldBy || heldBy === claimId) return false;
  const claimedAt = Date.parse(row.claimedAt ?? "");
  if (!Number.isFinite(claimedAt)) return false;
  return now.getTime() - claimedAt < BROWSER_LOCAL_CLAIM_LEASE_MS;
}

function dropExpiredHandoffs(
  handoffs: Record<string, StoredHandoff>,
  now: Date
): Record<string, StoredHandoff> {
  const next: Record<string, StoredHandoff> = {};
  for (const [sessionId, row] of Object.entries(handoffs)) {
    if (!handoffExpired(row, now)) next[sessionId] = row;
  }
  return next;
}

export const rememberBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly ownerUserId: string | null | undefined;
  readonly handoff: BrowserLocalCompleteHandoff;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? new Date();
    yield* updateHandoffFileEffect({
      orgId: input.orgId,
      env: input.env,
      change: (file) => ({
        version: 1,
        handoffs: {
          ...dropExpiredHandoffs(file.handoffs, now),
          [input.sessionId]: {
            ...input.handoff,
            ownerUserId: input.ownerUserId?.trim() || "",
            expiresAt: new Date(now.getTime() + BROWSER_LOCAL_HANDOFF_TTL_MS).toISOString(),
          },
        },
      }),
    });
  });

export const peekBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? new Date();
    const file = yield* readHandoffFileEffect({ orgId: input.orgId, env: input.env });
    const row = file.handoffs[input.sessionId];
    if (!row) return null;
    if (handoffExpired(row, now)) return null;
    if (!ownerMatches(row, input.actorUserId)) return null;
    return publicHandoff(row);
  });

/** Opening a thread must still succeed when the handoff store cannot be read. */
export const peekBrowserLocalCompleteOrNullEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, never> =>
  peekBrowserLocalCompleteEffect(input).pipe(Effect.orElseSucceed(() => null));

export const claimBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId?: string | null;
  readonly claimId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? new Date();
    const claimId = input.claimId.trim();
    if (!claimId) return null;
    let claimed: BrowserLocalCompleteHandoff | null = null;
    yield* updateHandoffFileEffect({
      orgId: input.orgId,
      env: input.env,
      change: (file) => {
        claimed = null;
        const row = file.handoffs[input.sessionId];
        if (!row) return file;
        const handoffs = { ...file.handoffs };
        if (handoffExpired(row, now)) {
          delete handoffs[input.sessionId];
          return { version: 1, handoffs };
        }
        if (!ownerMatches(row, input.actorUserId)) return file;
        if (claimIsHeldByOther(row, claimId, now)) return file;
        handoffs[input.sessionId] = {
          ...row,
          claimedBy: claimId,
          claimedAt: now.toISOString(),
        };
        claimed = publicHandoff(row);
        return { version: 1, handoffs };
      },
    });
    return claimed;
  });

export const takeBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? new Date();
    let taken: BrowserLocalCompleteHandoff | null = null;
    yield* updateHandoffFileEffect({
      orgId: input.orgId,
      env: input.env,
      change: (file) => {
        taken = null;
        const row = file.handoffs[input.sessionId];
        if (!row) return file;
        const handoffs = { ...file.handoffs };
        if (handoffExpired(row, now)) {
          delete handoffs[input.sessionId];
          return { version: 1, handoffs };
        }
        if (!ownerMatches(row, input.actorUserId)) return file;
        delete handoffs[input.sessionId];
        taken = publicHandoff(row);
        return { version: 1, handoffs };
      },
    });
    return taken;
  });

export const clearBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    yield* updateHandoffFileEffect({
      orgId: input.orgId,
      env: input.env,
      change: (file) => {
        if (!file.handoffs[input.sessionId]) return file;
        const handoffs = { ...file.handoffs };
        delete handoffs[input.sessionId];
        return { version: 1, handoffs };
      },
    });
  });

export const resetBrowserLocalCompleteForTestsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    yield* updateHandoffFileEffect({
      orgId: input.orgId,
      env: input.env,
      change: () => ({ version: 1, handoffs: {} }),
    });
  });

export function isMeshLocalEndpoint(url: string): boolean {
  try {
    return !isLoopbackHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

export const meshLocalHandoffIfVerifiedEffect = (input: {
  readonly orgId: string;
  readonly model: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly turnContextText?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const stored = yield* loadLocalInferenceEffect({ orgId: input.orgId, env });
    if (localInferenceEndpointWasRemoved(stored, env)) {
      return yield* Effect.fail(new Error(LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE));
    }
    const url = registeredLocalInferenceUrl(stored);
    if (!url || !isMeshLocalEndpoint(url)) return null;
    if (stored.phoneVerify?.status !== "ok" && stored.lastVerify?.status !== "ok") return null;
    const resolved = yield* resolveLocalChatBaseUrlEffect({ env, orgId: input.orgId });
    return {
      url: resolved.base,
      model: input.model,
      messages: applyTurnContextToMessages(input.messages, input.turnContextText),
    };
  });
