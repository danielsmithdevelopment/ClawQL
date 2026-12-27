/** Agent Chat terminal POST actions. */
import { NextResponse } from "next/server";

import { sessionIsAdmin } from "@/lib/api-auth";
import {
  attachAgentChatTerminal,
  closeAgentChatTerminal,
  createAgentChatTerminal,
  decideAgentChatTerminal,
  readAgentChatTerminalScrollback,
  readAgentChatTerminalStatus,
  resizeAgentChatTerminal,
  writeAgentChatTerminalInput,
} from "@/lib/managed/live/agent-chat-pty";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

export async function handleAgentChatTerminalAction(
  ctx: AgentChatActionContext
): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  const actor = {
    orgId: auth.session.orgId,
    sessionId: body.sessionId.trim(),
    actorUserId: auth.session.userId,
    isAdmin: sessionIsAdmin(auth.session),
  };
  try {
    if (body.action === "pty_status") {
      const terminal = await readAgentChatTerminalStatus(actor);
      return NextResponse.json({ terminal, source: "live" });
    }
    if (body.action === "pty_decide") {
      if (body.decision !== "allow-once" && body.decision !== "reject-once") {
        return NextResponse.json({ error: "decision is required" }, { status: 400 });
      }
      const terminal = await decideAgentChatTerminal({ ...actor, decision: body.decision });
      return NextResponse.json({ terminal, source: "live" });
    }
    if (body.action === "pty_create") {
      const pty = await createAgentChatTerminal({
        ...actor,
        cols: body.cols,
        rows: body.rows,
      });
      return NextResponse.json({ pty, source: "live" });
    }
    if (body.action === "pty_attach") {
      const pty = await attachAgentChatTerminal({
        ...actor,
        cols: body.cols,
        rows: body.rows,
      });
      return NextResponse.json({ pty, source: "live" });
    }
    if (body.action === "pty_input") {
      if (typeof body.data !== "string") {
        return NextResponse.json({ error: "data is required" }, { status: 400 });
      }
      const pty = await writeAgentChatTerminalInput({ ...actor, data: body.data });
      return NextResponse.json({ pty, source: "live" });
    }
    if (body.action === "pty_resize") {
      const pty = await resizeAgentChatTerminal({
        ...actor,
        cols: body.cols ?? 80,
        rows: body.rows ?? 24,
      });
      return NextResponse.json({ pty, source: "live" });
    }
    if (body.action === "pty_close") {
      const closed = await closeAgentChatTerminal({
        ...actor,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      return NextResponse.json({ ...closed, source: "live" });
    }
    const pty = await readAgentChatTerminalScrollback({
      ...actor,
      afterSeq: body.afterSeq,
    });
    return NextResponse.json({ pty, source: "live" });
  } catch (error) {
    if (error instanceof RunnerControlError) {
      return NextResponse.json(
        { error: error.message, ...(error.code ? { code: error.code } : {}) },
        { status: error.status }
      );
    }
    const forbidden =
      error instanceof Error &&
      (error.name === "AgentChatSessionForbiddenError" ||
        error.message.includes("Org admin role required"));
    const unavailable = error instanceof Error && error.message.includes("terminal is unavailable");
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Terminal action failed" },
      { status: forbidden ? 403 : unavailable ? 503 : 400 }
    );
  }
}
