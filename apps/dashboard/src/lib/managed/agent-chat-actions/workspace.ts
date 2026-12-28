/** Agent Chat workspace POST actions. */
import { NextResponse } from "next/server";

import { sessionIsAdmin } from "@/lib/api-auth";
import {
  acceptAgentChatGitConfig,
  RunnerControlError,
} from "@/lib/managed/live/agent-chat-runner-control";
import { startHostedAgentChatDevServer } from "@/lib/managed/live/agent-chat-runner-preview";
import {
  runAgentChatWorkspaceCommand,
  writeAgentChatWorkspaceFile,
} from "@/lib/managed/live/agent-chat-workspace-tools";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";

import { authorizeActionSession } from "./session-auth";
import type { AgentChatActionContext } from "./types";

export async function handleStartDevServer(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  try {
    if (isHostedExecutionBlocked(process.env)) {
      const started = await startHostedAgentChatDevServer({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        actor: auth.session.email || auth.session.userId,
        actorUserId: auth.session.userId,
        isAdmin: sessionIsAdmin(auth.session),
        url: body.url ?? null,
        command: body.command ?? null,
      });
      return NextResponse.json({
        session: started.session,
        ports: started.ports,
        pid: started.pid,
        devServer: started.devServer,
        source: "live",
      });
    }
    const { startAgentChatDevServer } = await import("@/lib/managed/live/agent-chat-dev-server");
    const started = await startAgentChatDevServer({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
      url: body.url ?? null,
      command: body.command ?? null,
    });
    return NextResponse.json({
      session: started.session,
      ports: started.ports,
      pid: started.pid,
      source: "live",
    });
  } catch (error) {
    if (error instanceof RunnerControlError) {
      return NextResponse.json(
        { error: error.message, ...(error.code ? { code: error.code } : {}) },
        { status: error.status }
      );
    }
    const code =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : null;
    const forbidden =
      error instanceof Error &&
      (error.name === "AgentChatSessionForbiddenError" ||
        error.message.includes("Org admin role required"));
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "Could not start the managed dev server",
        ...(code ? { code } : {}),
      },
      { status: forbidden ? 403 : 400 }
    );
  }
}

export async function handleWorkspaceCommandOrWrite(
  ctx: AgentChatActionContext
): Promise<Response> {
  const { req, auth, body } = ctx;
  if (!body.sessionId?.trim()) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId: body.sessionId.trim() });
  if (!allowed.ok) return allowed.response;
  try {
    if (body.action === "write_workspace_file") {
      if (!body.path?.trim() || typeof body.content !== "string") {
        return NextResponse.json({ error: "path and content are required" }, { status: 400 });
      }
      const file = await writeAgentChatWorkspaceFile({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        path: body.path.trim(),
        content: body.content,
        ifMatchContentHash:
          typeof body.ifMatchContentHash === "string" ? body.ifMatchContentHash : undefined,
        actorUserId: auth.session.userId,
      });
      return NextResponse.json({ file, source: "live" });
    }
    const kind = body.kind === "setup" || body.kind === "check" ? body.kind : "shell";
    const session = await runAgentChatWorkspaceCommand({
      orgId: auth.session.orgId,
      sessionId: body.sessionId.trim(),
      command: body.command ?? "",
      kind,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      isAdmin: sessionIsAdmin(auth.session),
    });
    return NextResponse.json({ session, source: "live" });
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
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Workspace action failed" },
      { status: forbidden ? 403 : 400 }
    );
  }
}

export async function handleAcceptGitConfig(ctx: AgentChatActionContext): Promise<Response> {
  const { auth, body } = ctx;
  const sessionId = body.sessionId?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
  }
  const expectedConfigHash =
    typeof body.expectedConfigHash === "string" ? body.expectedConfigHash.trim() : "";
  if (!expectedConfigHash) {
    return NextResponse.json({ error: "expectedConfigHash is required" }, { status: 400 });
  }
  const allowed = await authorizeActionSession({ auth, sessionId });
  if (!allowed.ok) return allowed.response;
  try {
    const accepted = await acceptAgentChatGitConfig({
      orgId: auth.session.orgId,
      sessionId,
      actorUserId: auth.session.userId,
      expectedConfigHash,
    });
    return NextResponse.json({
      session: accepted.session,
      acceptedKeys: accepted.acceptedKeys,
      configHash: accepted.configHash,
      source: "live",
    });
  } catch (error) {
    if (error instanceof RunnerControlError) {
      return NextResponse.json(
        { error: error.message, ...(error.code ? { code: error.code } : {}) },
        { status: error.status }
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Could not accept git config change" },
      { status: 400 }
    );
  }
}
