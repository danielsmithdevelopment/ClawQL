import { Effect } from "effect";

import { readManagedDataSource, resolveWithFallbackEffect } from "@/lib/managed/data-source";
import { SESSIONS } from "@/lib/managed/fixtures-ops";
import {
  filterAgentChatSessionsForActorEffect,
  PRIVATE_THREAD_REDACTED_TITLE,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  listAgentChatSessionsEffect,
  sessionRowStatus,
} from "@/lib/managed/live/agent-session-journal";

export type ManagedSessionRow = {
  readonly id: string;
  readonly name: string;
  readonly meta: string;
  readonly stats: string;
  readonly status: string;
  readonly tone: "ok" | "warn" | "danger" | "neutral";
  readonly active: boolean;
};

function relativeMeta(
  iso: string,
  providerLabel: string | null | undefined,
  modelId: string | null | undefined,
  codingAgent: string | null
): string {
  const who = providerLabel ?? codingAgent ?? "Provider not recorded";
  const model = modelId ? ` · ${modelId}` : "";
  return `${who}${model}, updated ${iso}`;
}

export const listManagedSessionsEffect = (
  input: {
    readonly orgId?: string | null;
    readonly actorUserId?: string | null;
    readonly isAdmin?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {}
): Effect.Effect<{
  readonly sessions: readonly ManagedSessionRow[];
  readonly source: "live" | "fixture";
}> => {
  const env = input.env ?? process.env;
  const actorUserId = input.actorUserId?.trim() || "";
  return resolveWithFallbackEffect({
    source: readManagedDataSource(env),
    fixture: [...SESSIONS],
    empty: [],
    env,
    isLiveUseful: (rows) => rows.length > 0,
    live: listAgentChatSessionsEffect({ orgId: input.orgId, env }).pipe(
      Effect.flatMap((rows) =>
        filterAgentChatSessionsForActorEffect({
          sessions: rows,
          orgId: input.orgId ?? "",
          actorUserId: input.actorUserId,
          isAdmin: input.isAdmin,
          env,
        })
      ),
      Effect.map((rows) =>
        rows.map((session) => {
          const view = sessionRowStatus(session);
          const owner = session.createdByUserId?.trim() || "";
          const redactedPrivate =
            session.usedPrivateNote === true &&
            session.title === PRIVATE_THREAD_REDACTED_TITLE &&
            (!owner || owner !== actorUserId);
          return {
            id: session.id,
            name: redactedPrivate ? PRIVATE_THREAD_REDACTED_TITLE : session.title,
            meta: redactedPrivate
              ? `Updated ${session.updatedAt}`
              : relativeMeta(
                  session.updatedAt,
                  session.providerLabel,
                  session.modelId,
                  session.codingAgent
                ),
            stats: redactedPrivate
              ? "Private thread · approval required"
              : `${session.messages.length} messages · approval required`,
            status: view.status,
            tone: view.tone,
            active: view.active,
          };
        })
      ),
      Effect.catch(() => Effect.succeed([] as ManagedSessionRow[]))
    ),
  }).pipe(Effect.map(({ data, source }) => ({ sessions: data, source })));
};
