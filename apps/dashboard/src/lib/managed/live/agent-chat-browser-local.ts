/**
 * Hosted Agent Chat cannot reach a private tailnet name. After a browser
 * verify, local turns complete in the joined browser or phone and the reply
 * is journaled here. The hosted server never fetches the node.
 *
 * Pending handoffs live in the org-scoped managed store so a second console
 * server or a restart can still return them to the session owner.
 */
import { updateJsonObject } from "clawql-core";
import { Effect } from "effect";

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
};

type HandoffFile = {
  readonly version: 1;
  readonly handoffs: Record<string, StoredHandoff>;
};

export const BROWSER_LOCAL_HANDOFF_TTL_MS = 10 * 60 * 1000;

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
      };
    }
  }
  return { version: 1, handoffs };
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
        updateJsonObject(path, (current) => {
          const file = input.change(parseHandoffFile(current));
          return { version: 1, handoffs: file.handoffs };
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return parseHandoffFile(next);
  });

function publicHandoff(row: StoredHandoff): BrowserLocalCompleteHandoff {
  return { url: row.url, model: row.model, messages: row.messages };
}

function ownerMatches(row: StoredHandoff, actorUserId: string | null | undefined): boolean {
  const owner = row.ownerUserId.trim();
  const actor = actorUserId?.trim() || "";
  return Boolean(owner && actor && owner === actor);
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
          ...file.handoffs,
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
    let visible: BrowserLocalCompleteHandoff | null = null;
    yield* updateHandoffFileEffect({
      orgId: input.orgId,
      env: input.env,
      change: (file) => {
        visible = null;
        const row = file.handoffs[input.sessionId];
        if (!row) return file;
        if (Date.parse(row.expiresAt) <= now.getTime()) {
          const handoffs = { ...file.handoffs };
          delete handoffs[input.sessionId];
          return { version: 1, handoffs };
        }
        if (!ownerMatches(row, input.actorUserId)) return file;
        visible = publicHandoff(row);
        return file;
      },
    });
    return visible;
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
        if (Date.parse(row.expiresAt) <= now.getTime()) {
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
      messages: input.messages,
    };
  });
