/**
 * T15 step 6 — Save an edited Agent Chat answer to Ontologiql memory.
 *
 * Rules:
 * - Nothing is saved automatically; a person reviews/edits title and text first.
 * - Enforces shared thread access (owner/admin; owner-only on private threads).
 * - Always creates a new unique file (`createNew: true`) so existing notes are never overwritten.
 * - Starts as "Only me" (`visibility: "private"`) by default (T43).
 * - Notes saved from a `localOnly` thread include `data:local-only` atomically on initial write (T24 step 4).
 */
import { randomBytes } from "node:crypto";

import { DATA_LOCAL_ONLY_LABEL } from "clawql-core";
import { Effect } from "effect";

import {
  AgentChatSessionForbiddenError,
  loadAuthorizedAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { appendManagedAuditChainEntryEffect } from "@/lib/managed/live/audit-chain";
import { clockTime } from "@/lib/managed/live/impersonation";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";

const TITLE_MAX = 140;
const CONTENT_MAX = 64_000;

export type SaveAgentChatToMemoryResult = {
  readonly ok: true;
  readonly path: string;
  readonly title: string;
  readonly visibility: "private" | "org";
  readonly localOnly: boolean;
};

export const saveAgentChatMessageToMemoryEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
  readonly title: string;
  readonly content: string;
  readonly visibility?: "private" | "org" | null;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<SaveAgentChatToMemoryResult, AgentChatSessionForbiddenError | Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const title = input.title.trim().replace(/\s+/g, " ").slice(0, TITLE_MAX);
    const content = input.content.trim();
    if (!title) {
      return yield* Effect.fail(new Error("Title is required"));
    }
    if (!content) {
      return yield* Effect.fail(new Error("Text is required"));
    }
    if (content.length > CONTENT_MAX) {
      return yield* Effect.fail(new Error("Text is too long to save in one note"));
    }
    const visibility: "private" | "org" = input.visibility === "org" ? "org" : "private";
    const ownerUserId = input.actorUserId.trim();
    if (visibility === "private" && !ownerUserId) {
      return yield* Effect.fail(new Error("A signed-in user is required to save a private note"));
    }

    const session = yield* loadAuthorizedAgentChatSessionEffect({
      sessionId: input.sessionId,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
      env,
    });
    if (!session) {
      return yield* Effect.fail(new Error("Session not found"));
    }

    const vault = yield* resolveDashboardManagedHomeEffect({
      orgId: input.orgId,
      env,
    }).pipe(Effect.mapError((err) => new Error(err.detail ?? err.reason ?? "Vault unavailable")));

    const [ingestMod, vaultConfigMod] = yield* Effect.promise(() =>
      Promise.all([import("clawql-memory/ingest/ingest"), import("clawql-memory/vault/config")])
    );

    const isLocalOnly = session.localOnly === true;
    const ingested = yield* Effect.tryPromise({
      try: () =>
        vaultConfigMod.runWithVaultRoot(vault, () =>
          ingestMod.executeMemoryIngestCore(vault, {
            title,
            insights: content,
            sessionId: session.id,
            ownerUserId: ownerUserId || undefined,
            visibility,
            append: false,
            createNew: true,
            ...(isLocalOnly ? { ifcLabels: [DATA_LOCAL_ONLY_LABEL] } : {}),
          })
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!ingested.ok || !ingested.path) {
      return yield* Effect.fail(new Error(ingested.error || "Could not save note to memory"));
    }

    const { opaqueNoteIdForVaultPath } = yield* Effect.promise(
      () => import("clawql-memory/visibility/admin-private")
    );
    const noteId = yield* Effect.tryPromise({
      try: () => opaqueNoteIdForVaultPath({ vault, path: ingested.path! }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    yield* appendManagedAuditChainEntryEffect({
      entry: {
        id: `aud_${randomBytes(8).toString("hex")}`,
        orgId: input.orgId,
        time: clockTime(),
        actor: input.actor,
        action: "agent_chat.save_to_memory",
        outcome: `Saved note (noteId=${noteId}); session=${session.id}; visibility=${visibility}; localOnly=${isLocalOnly}`,
        tone: "ok",
        noteId,
        privateOwnerUserId: visibility === "private" ? ownerUserId || undefined : undefined,
        privateItem: visibility === "private" ? true : undefined,
        details: {
          noteId,
          sessionId: session.id,
          visibility,
          localOnly: isLocalOnly,
          ...(visibility === "private" && ownerUserId ? { ownerUserId } : {}),
        },
      },
      env,
    }).pipe(Effect.catch(() => Effect.void));

    return {
      ok: true as const,
      path: ingested.path,
      title,
      visibility,
      localOnly: isLocalOnly,
    };
  });
