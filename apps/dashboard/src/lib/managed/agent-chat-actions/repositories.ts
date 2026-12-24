/** Agent Chat repository POST actions. */
import { NextResponse } from "next/server";

import { Effect } from "effect";

import { requireManagedAdminSession } from "@/lib/api-auth";
import { effectExitFailureMessage } from "@/lib/effect-exit-message";
import {
  ensureAgentChatRepositoryBaseEffect,
  evictAgentChatRepositoryBaseEffect,
} from "@/lib/managed/live/agent-chat-repo-materialize";
import { addAgentChatRunnerHostEffect } from "@/lib/managed/live/agent-chat-runner-hosts";
import {
  addAgentChatRegisteredRepositoryEffect,
  listAgentChatRegisteredRepositoriesEffect,
  removeAgentChatRegisteredRepositoryEffect,
  updateAgentChatRepositoryCommandsEffect,
  updateAgentChatRepositoryIncludePathsEffect,
  updateAgentChatRepositoryProjectMcpEffect,
} from "@/lib/managed/live/agent-chat-repository-registry";

import type { AgentChatActionContext } from "./types";

export async function handleAddRepository(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.fullName?.trim()) {
    return NextResponse.json({ error: "fullName is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    addAgentChatRegisteredRepositoryEffect({
      orgId: admin.session.orgId,
      fullName: body.fullName,
      defaultRef: body.defaultRef ?? body.repository?.ref ?? null,
      actor: admin.session.email || admin.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not add repository") },
      { status: 400 }
    );
  }
  return NextResponse.json({ repository: exit.value, source: "live" });
}

export async function handleSetRepositoryCommands(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    updateAgentChatRepositoryCommandsEffect({
      orgId: admin.session.orgId,
      repositoryId: body.repositoryId.trim(),
      setupCommand: body.setupCommand,
      checkCommand: body.checkCommand,
      startCommand: body.startCommand,
      actor: admin.session.email || admin.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not store repository commands") },
      { status: 400 }
    );
  }
  return NextResponse.json({ repository: exit.value, source: "live" });
}

export async function handleSetRepositoryIncludePaths(
  ctx: AgentChatActionContext
): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    updateAgentChatRepositoryIncludePathsEffect({
      orgId: admin.session.orgId,
      repositoryId: body.repositoryId.trim(),
      includePaths: body.includePaths ?? [],
      actor: admin.session.email || admin.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not store include paths") },
      { status: 400 }
    );
  }
  return NextResponse.json({ repository: exit.value, source: "live" });
}

export async function handleSetRepositoryMcp(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    updateAgentChatRepositoryProjectMcpEffect({
      orgId: admin.session.orgId,
      repositoryId: body.repositoryId.trim(),
      mcpServers: body.mcpServers,
      skillPaths: body.skillPaths,
      skillAllowlist: body.skillAllowlist,
      actor: admin.session.email || admin.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not store repository MCP servers") },
      { status: 400 }
    );
  }
  return NextResponse.json({ repository: exit.value, source: "live" });
}

export async function handleAddRunnerHost(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  const exit = await Effect.runPromiseExit(
    addAgentChatRunnerHostEffect({
      orgId: admin.session.orgId,
      label: body.runnerLabel ?? "",
      url: body.runnerUrl ?? "",
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not add runner host") },
      { status: 400 }
    );
  }
  return NextResponse.json({ host: exit.value, source: "live" });
}

export async function handleRemoveRepository(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    removeAgentChatRegisteredRepositoryEffect({
      orgId: admin.session.orgId,
      repositoryId: body.repositoryId.trim(),
      actor: admin.session.email || admin.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not remove repository") },
      { status: 400 }
    );
  }
  return NextResponse.json({ ...exit.value, source: "live" });
}

export async function handleEnsureRepositoryBase(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const listed = yield* listAgentChatRegisteredRepositoriesEffect({
        orgId: admin.session.orgId,
      });
      const registered = listed.find((row) => row.id === body.repositoryId?.trim());
      if (!registered) {
        return yield* Effect.fail(new Error("Repository not found in registry"));
      }
      const base = yield* ensureAgentChatRepositoryBaseEffect({
        orgId: admin.session.orgId,
        registered,
        ref: body.defaultRef ?? registered.defaultRef,
      });
      const refreshed = (yield* listAgentChatRegisteredRepositoriesEffect({
        orgId: admin.session.orgId,
      })).find((row) => row.id === registered.id);
      return { base, repository: refreshed ?? registered };
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not refresh repository base") },
      { status: 400 }
    );
  }
  return NextResponse.json({ ...exit.value, source: "live" });
}

export async function handleEvictRepositoryBase(ctx: AgentChatActionContext): Promise<Response> {
  const { req, auth, body } = ctx;
  const admin = await requireManagedAdminSession(req);
  if (!admin.ok) return admin.response;
  if (!body.repositoryId?.trim()) {
    return NextResponse.json({ error: "repositoryId is required" }, { status: 400 });
  }
  const exit = await Effect.runPromiseExit(
    evictAgentChatRepositoryBaseEffect({
      orgId: admin.session.orgId,
      repositoryId: body.repositoryId.trim(),
      actor: admin.session.email || admin.session.userId,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not evict repository base") },
      { status: 400 }
    );
  }
  return NextResponse.json({ ...exit.value, source: "live" });
}
