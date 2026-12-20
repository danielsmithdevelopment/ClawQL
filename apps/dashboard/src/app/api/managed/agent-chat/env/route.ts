/**
 * Agent-scoped Agent Chat environment API.
 * Authenticated by the per-turn MCP bearer (org + session bound).
 */
import { Effect } from "effect";

import { validateAgentChatTurnTokenEffect } from "clawql-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import { runAgentChatEnvOperationEffect } from "@/lib/managed/live/agent-chat-env";

export const runtime = "nodejs";

function bearerFrom(req: Request): string {
  const auth = req.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return "";
}

export async function POST(req: Request) {
  if (!isManagedConsole()) {
    return Response.json({ error: "Managed console only" }, { status: 404 });
  }
  const token = bearerFrom(req);
  if (!token) {
    return Response.json({ error: "Agent Chat turn token required" }, { status: 401 });
  }
  const claimsExit = await Effect.runPromiseExit(
    validateAgentChatTurnTokenEffect({ bearerToken: token })
  );
  if (claimsExit._tag === "Failure") {
    return Response.json({ error: "Agent Chat turn token refused" }, { status: 401 });
  }
  const claims = claimsExit.value;
  const orgId = claims.orgId?.trim() || claims.tenantId?.trim() || "";
  const sessionId = claims.sessionId?.trim() || "";
  if (!orgId || !sessionId) {
    return Response.json(
      { error: "Turn token is missing org or session binding" },
      { status: 401 }
    );
  }

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    return Response.json({ error: "JSON body required" }, { status: 400 });
  }

  const operation = typeof body.operation === "string" ? body.operation : "";
  const exit = await Effect.runPromiseExit(
    runAgentChatEnvOperationEffect({
      bind: {
        orgId,
        sessionId,
        actor: claims.sub?.trim() || `agent-chat:${sessionId}`,
      },
      operation,
      childSessionId: typeof body.childSessionId === "string" ? body.childSessionId : null,
      prompt: typeof body.prompt === "string" ? body.prompt : null,
      timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : null,
      repository: typeof body.repository === "string" ? body.repository : null,
      repositoryFullName:
        typeof body.repositoryFullName === "string" ? body.repositoryFullName : null,
      repositoryId: typeof body.repositoryId === "string" ? body.repositoryId : null,
      parentSessionId: typeof body.parentSessionId === "string" ? body.parentSessionId : null,
      orgId: typeof body.orgId === "string" ? body.orgId : null,
      sessionId: typeof body.sessionId === "string" ? body.sessionId : null,
    })
  );
  if (exit._tag === "Failure") {
    const message = effectExitFailureMessage(exit, "Environment operation failed");
    const status = /not found/i.test(message) ? 404 : 400;
    return Response.json({ error: message }, { status });
  }
  return Response.json(exit.value);
}
