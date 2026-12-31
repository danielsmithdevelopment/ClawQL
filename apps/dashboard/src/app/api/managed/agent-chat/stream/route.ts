import { Effect } from "effect";

import { requireManagedOrgSession, sessionIsAdmin } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { isStillOrgAdminEffect } from "@/lib/managed/org-role";
import { assertCanAccessAgentChatSessionEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import { expireRunnerCommandsForSessionEffect } from "@/lib/managed/live/runner-channel";
import { readAgentChatPartialEffect } from "@/lib/managed/live/runner-channel-partials";
import {
  getAgentChatSessionEffect,
  type AgentChatActivity,
  type AgentChatMessage,
} from "@/lib/managed/live/agent-session-journal";

export const runtime = "nodejs";

const COMMENT_MS = 15_000;
const RECHECK_MS = 60_000;

function streamInterval(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  if (env.CLAWQL_E2E_HARNESS !== "1") return fallback;
  const raw = Number(env[key] ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

type ThreadSnapshot = {
  readonly status: string | null;
  readonly reason: string | null;
  readonly pendingPermission: unknown;
  readonly pendingGitConfigChange: unknown;
  readonly activity: readonly AgentChatActivity[];
  readonly messages: readonly AgentChatMessage[];
  readonly partial: string | null;
};

function sameRows<T extends { readonly id: string }>(
  previous: readonly T[],
  next: readonly T[]
): boolean {
  return (
    previous.length === next.length &&
    previous.every(
      (row, index) =>
        row.id === next[index]?.id && JSON.stringify(row) === JSON.stringify(next[index])
    )
  );
}

function changedRows<T extends { readonly id: string }>(
  previous: readonly T[],
  next: readonly T[]
): { readonly appended: T[]; readonly updated: T[] } | null {
  if (next.length < previous.length) return null;
  for (let index = 0; index < previous.length; index += 1) {
    if (previous[index]?.id !== next[index]?.id) return null;
  }
  const updated = next
    .slice(0, previous.length)
    .filter((row, index) => JSON.stringify(row) !== JSON.stringify(previous[index]));
  return { appended: next.slice(previous.length), updated };
}

export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return Response.json({ error: "Managed console only" }, { status: 404 });
  }
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;
  const sessionId = new URL(req.url).searchParams.get("sessionId")?.trim() ?? "";
  if (!sessionId) return Response.json({ error: "sessionId is required" }, { status: 400 });

  const loaded = await Effect.runPromise(
    getAgentChatSessionEffect({ id: sessionId, orgId: auth.session.orgId })
  );
  if (!loaded || loaded.deletedAt) {
    return Response.json({ error: "Session not found" }, { status: 404 });
  }
  const initialAccess = await Effect.runPromiseExit(
    assertCanAccessAgentChatSessionEffect({
      session: loaded,
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    })
  );
  if (initialAccess._tag === "Failure") {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }
  const openWithoutAdmin = await Effect.runPromiseExit(
    assertCanAccessAgentChatSessionEffect({
      session: loaded,
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
      isAdmin: false,
    })
  );
  // Someone else's thread, open only because the viewer is an admin. Confirm that again
  // before each new piece of it, not just on the slower recheck.
  const viewerMustBeAdmin = openWithoutAdmin._tag === "Failure";
  const viewerStillAllowed = () =>
    viewerMustBeAdmin
      ? Effect.runPromise(
          isStillOrgAdminEffect({ orgId: auth.session.orgId, userId: auth.session.userId })
        )
      : Promise.resolve(true);

  const encoder = new TextEncoder();
  const commentMs = streamInterval(process.env, "CLAWQL_AGENT_CHAT_STREAM_COMMENT_MS", COMMENT_MS);
  const recheckMs = streamInterval(process.env, "CLAWQL_AGENT_CHAT_STREAM_RECHECK_MS", RECHECK_MS);
  let closed = false;
  let comment: ReturnType<typeof setInterval> | undefined;
  let updates: ReturnType<typeof setInterval> | undefined;
  let recheck: ReturnType<typeof setInterval> | undefined;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;

  const close = () => {
    if (closed) return;
    closed = true;
    if (comment) clearInterval(comment);
    if (updates) clearInterval(updates);
    if (recheck) clearInterval(recheck);
    try {
      controllerRef?.close();
    } catch {
      // Already closed.
    }
  };

  const stream = new ReadableStream({
    async start(controller) {
      controllerRef = controller;
      const send = (chunk: string) => {
        if (closed) return;
        controller.enqueue(encoder.encode(chunk));
      };
      let previous: ThreadSnapshot | null = null;
      let initialSession: typeof loaded | null = loaded;
      const readSnapshot = async (): Promise<ThreadSnapshot | null> => {
        let loadedSession = initialSession;
        initialSession = null;
        if (!loadedSession) {
          loadedSession = await Effect.runPromise(
            getAgentChatSessionEffect({ id: sessionId, orgId: auth.session.orgId })
          );
          if (!loadedSession || loadedSession.deletedAt) return null;
          const access = await Effect.runPromiseExit(
            assertCanAccessAgentChatSessionEffect({
              session: loadedSession,
              orgId: auth.session.orgId,
              actorUserId: auth.session.userId,
              isAdmin: sessionIsAdmin(auth.session),
            })
          );
          if (access._tag === "Failure") return null;
        }
        const isActiveTurn =
          loadedSession.status === "working" || loadedSession.status === "waiting_approval";
        const [session, partial] = await Promise.all([
          isActiveTurn
            ? Effect.runPromise(
                expireRunnerCommandsForSessionEffect({
                  orgId: auth.session.orgId,
                  session: loadedSession,
                })
              ).catch(() => loadedSession!)
            : Promise.resolve(loadedSession),
          Effect.runPromise(readAgentChatPartialEffect({ orgId: auth.session.orgId, sessionId })),
        ]);
        return {
          status: session.status ?? null,
          reason: session.reason ?? null,
          pendingPermission: session.pendingPermission ?? null,
          pendingGitConfigChange: session.pendingGitConfigChange ?? null,
          activity: session.activity ?? [],
          messages: session.messages ?? [],
          partial: partial?.text ?? null,
        };
      };
      const snapshot = async () => {
        if (closed || req.signal.aborted) {
          close();
          return;
        }
        const current = await readSnapshot();
        if (!current) {
          close();
          return;
        }
        if (!previous) {
          previous = current;
          send(`data: ${JSON.stringify({ kind: "snapshot", ...current })}\n\n`);
          return;
        }
        if (JSON.stringify(current) !== JSON.stringify(previous) && !(await viewerStillAllowed())) {
          close();
          return;
        }
        const messages = changedRows(previous.messages, current.messages);
        const activity = changedRows(previous.activity, current.activity);
        if (!messages || !activity) {
          previous = current;
          send(`data: ${JSON.stringify({ kind: "snapshot", ...current })}\n\n`);
          return;
        }
        const delta: Record<string, unknown> = { kind: "delta" };
        if (current.status !== previous.status) delta.status = current.status;
        if (current.reason !== previous.reason) delta.reason = current.reason;
        if (
          JSON.stringify(current.pendingPermission) !== JSON.stringify(previous.pendingPermission)
        ) {
          delta.pendingPermission = current.pendingPermission;
        }
        if (
          JSON.stringify(current.pendingGitConfigChange) !==
          JSON.stringify(previous.pendingGitConfigChange)
        ) {
          delta.pendingGitConfigChange = current.pendingGitConfigChange;
        }
        if (current.partial !== previous.partial) delta.partial = current.partial;
        if (messages.appended.length > 0) delta.messagesAppended = messages.appended;
        if (messages.updated.length > 0) delta.messagesUpdated = messages.updated;
        if (activity.appended.length > 0) delta.activityAppended = activity.appended;
        if (activity.updated.length > 0) delta.activityUpdated = activity.updated;
        if (
          sameRows(previous.messages, current.messages) &&
          sameRows(previous.activity, current.activity) &&
          Object.keys(delta).length === 1
        ) {
          return;
        }
        previous = current;
        send(`data: ${JSON.stringify(delta)}\n\n`);
      };
      await snapshot();
      if (req.signal.aborted) {
        close();
        return;
      }
      comment = setInterval(() => {
        try {
          send(": keepalive\n\n");
        } catch {
          close();
        }
      }, commentMs);
      updates = setInterval(() => {
        void snapshot().catch(() => close());
      }, 500);
      recheck = setInterval(() => {
        void requireManagedOrgSession(req)
          .then(async (again) => {
            if (!again.ok) {
              close();
              return;
            }
            const session = await Effect.runPromise(
              getAgentChatSessionEffect({ id: sessionId, orgId: again.session.orgId })
            );
            if (!session || session.deletedAt) {
              close();
              return;
            }
            const access = await Effect.runPromiseExit(
              assertCanAccessAgentChatSessionEffect({
                session,
                orgId: again.session.orgId,
                actorUserId: again.session.userId,
                isAdmin: sessionIsAdmin(again.session),
              })
            );
            if (access._tag === "Failure") close();
          })
          .catch(() => close());
      }, recheckMs);
      req.signal.addEventListener("abort", () => close());
    },
    cancel() {
      close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
