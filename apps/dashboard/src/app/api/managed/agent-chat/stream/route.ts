import { Effect } from "effect";

import { requireManagedOrgSession, sessionIsAdmin } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { expireRunnerCommandsForSessionEffect } from "@/lib/managed/live/runner-channel";
import { readAgentChatPartialEffect } from "@/lib/managed/live/runner-channel-partials";
import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";

export const runtime = "nodejs";

const COMMENT_MS = 15_000;
const RECHECK_MS = 60_000;

function streamInterval(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  if (env.CLAWQL_E2E_HARNESS !== "1") return fallback;
  const raw = Number(env[key] ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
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
  if (!loaded) return Response.json({ error: "Session not found" }, { status: 404 });
  const owner = loaded.createdByUserId?.trim() || "";
  if (!sessionIsAdmin(auth.session) && owner !== auth.session.userId) {
    return Response.json({ error: "Forbidden" }, { status: 403 });
  }

  const encoder = new TextEncoder();
  const commentMs = streamInterval(process.env, "CLAWQL_AGENT_CHAT_STREAM_COMMENT_MS", COMMENT_MS);
  const recheckMs = streamInterval(process.env, "CLAWQL_AGENT_CHAT_STREAM_RECHECK_MS", RECHECK_MS);
  let closed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const send = (chunk: string) => {
        if (closed) return;
        controller.enqueue(encoder.encode(chunk));
      };
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(comment);
        clearInterval(updates);
        clearInterval(recheck);
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      };
      let lastPayload = "";
      const snapshot = async () => {
        const loadedSession = await Effect.runPromise(
          getAgentChatSessionEffect({ id: sessionId, orgId: auth.session.orgId })
        );
        const session = loadedSession
          ? await Effect.runPromise(
              expireRunnerCommandsForSessionEffect({
                orgId: auth.session.orgId,
                session: loadedSession,
              })
            ).catch(() => loadedSession)
          : null;
        const partial = await Effect.runPromise(
          readAgentChatPartialEffect({ orgId: auth.session.orgId, sessionId })
        );
        const payload = JSON.stringify({
          status: session?.status ?? null,
          reason: session?.reason ?? null,
          pendingPermission: session?.pendingPermission ?? null,
          activity: session?.activity ?? [],
          messages: session?.messages ?? [],
          partial: partial?.text ?? null,
        });
        if (payload === lastPayload) return;
        lastPayload = payload;
        send(`data: ${payload}\n\n`);
      };
      await snapshot();
      const comment = setInterval(() => send(": keepalive\n\n"), commentMs);
      const updates = setInterval(() => {
        void snapshot().catch(() => close());
      }, 500);
      const recheck = setInterval(() => {
        void requireManagedOrgSession(req)
          .then(async (again) => {
            if (!again.ok) {
              close();
              return;
            }
            const session = await Effect.runPromise(
              getAgentChatSessionEffect({ id: sessionId, orgId: again.session.orgId })
            );
            const stillOwner =
              session &&
              (sessionIsAdmin(again.session) || session.createdByUserId === again.session.userId);
            if (!stillOwner) close();
          })
          .catch(() => close());
      }, recheckMs);
      req.signal.addEventListener("abort", () => close());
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
