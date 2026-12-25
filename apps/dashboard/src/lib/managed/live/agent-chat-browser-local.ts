/**
 * Hosted Agent Chat cannot reach a private tailnet name. After a browser
 * verify, local turns complete in the joined browser or phone and the reply
 * is journaled here. The hosted server never fetches the node.
 *
 * Pending handoffs live in the org-scoped managed store so a second console
 * server or a restart can still return them to the session owner.
 */
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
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
      const messages = Array.isArray(row.messages)
        ? row.messages.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const message = item as Record<string, unknown>;
            if (message.role !== "user" && message.role !== "assistant") return [];
            if (typeof message.content !== "string") return [];
            return [{ role: message.role, content: message.content }];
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

const loadHandoffFileEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<{ path: string; file: HandoffFile }, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveHandoffPathEffect(input);
    const parsed = yield* Effect.tryPromise({
      try: () => readJsonObjectFile(path),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return { path, file: parseHandoffFile(parsed) };
  });

const saveHandoffFileEffect = (input: {
  readonly path: string;
  readonly file: HandoffFile;
}): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () => writeJsonObjectFileAtomic(input.path, input.file, { mode: 0o600 }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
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
    const loaded = yield* loadHandoffFileEffect(input);
    const now = input.now ?? new Date();
    const next: Record<string, StoredHandoff> = { ...loaded.file.handoffs };
    next[input.sessionId] = {
      ...input.handoff,
      ownerUserId: input.ownerUserId?.trim() || "",
      expiresAt: new Date(now.getTime() + BROWSER_LOCAL_HANDOFF_TTL_MS).toISOString(),
    };
    yield* saveHandoffFileEffect({ path: loaded.path, file: { version: 1, handoffs: next } });
  });

export const peekBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const loaded = yield* loadHandoffFileEffect(input);
    const row = loaded.file.handoffs[input.sessionId];
    if (!row) return null;
    const now = input.now ?? new Date();
    if (Date.parse(row.expiresAt) <= now.getTime()) {
      const next = { ...loaded.file.handoffs };
      delete next[input.sessionId];
      yield* saveHandoffFileEffect({ path: loaded.path, file: { version: 1, handoffs: next } });
      return null;
    }
    if (!ownerMatches(row, input.actorUserId)) return null;
    return publicHandoff(row);
  });

export const takeBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actorUserId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
}): Effect.Effect<BrowserLocalCompleteHandoff | null, Error> =>
  Effect.gen(function* () {
    const peeked = yield* peekBrowserLocalCompleteEffect(input);
    if (!peeked) return null;
    const loaded = yield* loadHandoffFileEffect(input);
    const next = { ...loaded.file.handoffs };
    delete next[input.sessionId];
    yield* saveHandoffFileEffect({ path: loaded.path, file: { version: 1, handoffs: next } });
    return peeked;
  });

export const clearBrowserLocalCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const loaded = yield* loadHandoffFileEffect(input);
    if (!loaded.file.handoffs[input.sessionId]) return;
    const next = { ...loaded.file.handoffs };
    delete next[input.sessionId];
    yield* saveHandoffFileEffect({ path: loaded.path, file: { version: 1, handoffs: next } });
  });

export const resetBrowserLocalCompleteForTestsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const path = yield* resolveHandoffPathEffect(input);
    yield* saveHandoffFileEffect({ path, file: { version: 1, handoffs: {} } });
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
