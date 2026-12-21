import { Effect } from "effect";
import { NextResponse } from "next/server";

import {
  isE2eApprovalProof,
  isWebAuthnApprovalProof,
  requireManagedAdminSession,
  requireManagedOrgSession,
  sessionCanApprove,
  sessionIsAdmin,
  type ApprovalProofInput,
} from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import { isHighTierAgentChatPermission } from "@/lib/managed/agent-chat-high-tier";
import {
  issueApproveChallengeEffect,
  originFromRequest,
  rpIdFromRequest,
  verifyApproveAssertionEffect,
} from "@/lib/managed/approve-webauthn";
import { getAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import {
  AgentChatGuestLinkError,
  createAgentChatGuestLinkEffect,
  listAgentChatGuestLinksEffect,
  revokeAgentChatGuestLinkEffect,
} from "@/lib/managed/live/agent-chat-guest-links";
import { listAgentChatDiffEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import { requestOpenAgentChatPullRequestEffect } from "@/lib/managed/live/agent-chat-pr";
import { watchAgentChatPullRequestChecksEffect } from "@/lib/managed/live/agent-chat-pr-watch";
import { revertAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-revert";
import {
  deriveHttpsCloneUrl,
  listAgentChatRepositoriesEffect,
  normalizeRepositoryInput,
} from "@/lib/managed/live/agent-chat-provision";
import {
  ensureAgentChatRepositoryBaseEffect,
  evictAgentChatRepositoryBaseEffect,
} from "@/lib/managed/live/agent-chat-repo-materialize";
import { registerAgentChatAcpAgentEffect } from "@/lib/managed/live/agent-chat-acp-hatch";
import {
  addAgentChatRegisteredRepositoryEffect,
  listAgentChatRegisteredRepositoriesEffect,
  removeAgentChatRegisteredRepositoryEffect,
  updateAgentChatRepositoryCommandsEffect,
  updateAgentChatRepositoryIncludePathsEffect,
  updateAgentChatRepositoryProjectMcpEffect,
} from "@/lib/managed/live/agent-chat-repository-registry";
import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import {
  addAgentChatRunnerHostEffect,
  listAgentChatRunnerHostsEffect,
  probeAgentChatRunnerHosts,
} from "@/lib/managed/live/agent-chat-runner-hosts";
import {
  listAgentChatWorkspaceFiles,
  readAgentChatWorkspaceFile,
  runAgentChatWorkspaceCommand,
  writeAgentChatWorkspaceFile,
} from "@/lib/managed/live/agent-chat-workspace-tools";
import {
  attachAgentChatTerminal,
  createAgentChatTerminal,
  decideAgentChatTerminal,
  readAgentChatTerminalScrollback,
  readAgentChatTerminalStatus,
  resizeAgentChatTerminal,
  writeAgentChatTerminalInput,
} from "@/lib/managed/live/agent-chat-pty";
import {
  fetchHostedBrowserFrame,
  formatVisualReplyDraft,
  journalHostedBrowserCapture,
  postHostedBrowserAction,
  readHostedBrowserStatus,
} from "@/lib/managed/live/agent-chat-hosted-browser";
import {
  decideAgentChatPermissionEffect,
  listAgentChatProvidersEffect,
  noteAgentChatConsoleRestartEffect,
  reattachAgentChatSessionEffect,
  reconcileBlockedAgentChatSessionsEffect,
  reconcileOrphanAgentChatSessionsEffect,
  recordBrowserLocalFailureEffect,
  recordBrowserLocalReplyEffect,
  sendAgentChatTurnEffect,
  takeBrowserLocalComplete,
  stopAgentChatTurnEffect,
} from "@/lib/managed/live/agent-chat-turn";
import {
  AgentChatSessionForbiddenError,
  archiveAgentChatSessionEffect,
  delegateAgentChatSessionEffect,
  deleteAgentChatSessionEffect,
  forkAgentChatSessionEffect,
  renameAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
} from "@/lib/managed/live/agent-session-journal";
import { enforceManagedRateLimit } from "@/lib/managed/rate-limit";

export const runtime = "nodejs";

const AGENT_CHAT_PERMISSION_KIND = "agent_chat_permission";

function isSessionForbiddenExit(exit: {
  readonly _tag: "Failure";
  readonly cause: unknown;
}): boolean {
  const first = firstEffectFailureError(exit.cause);
  if (first instanceof AgentChatSessionForbiddenError) return true;
  if (!first || typeof first !== "object") return false;
  const name = "name" in first ? String((first as { name?: unknown }).name ?? "") : "";
  const tag = "_tag" in first ? String((first as { _tag?: unknown })._tag ?? "") : "";
  return name === "AgentChatSessionForbiddenError" || tag === "AgentChatSessionForbiddenError";
}

function managedOnly(): NextResponse | null {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

export async function GET(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const url = new URL(req.url);
  const sessionId = url.searchParams.get("sessionId")?.trim();
  const checkpointRef = url.searchParams.get("checkpointRef")?.trim();
  const diffScopeRaw = url.searchParams.get("diffScope")?.trim();
  const hideWhitespace = url.searchParams.get("hideWhitespace") === "1";
  const personOnly = url.searchParams.get("personOnly") === "1";
  const listRepos = url.searchParams.get("listRepos") === "1";
  const listRunners = url.searchParams.get("listRunners") === "1";
  const workspaceFiles = url.searchParams.get("workspaceFiles") === "1";
  const workspaceFile = url.searchParams.get("workspaceFile")?.trim();
  const browser = url.searchParams.get("browser") === "1";
  const browserFrame = url.searchParams.get("browserFrame") === "1";
  const includeArchived = url.searchParams.get("includeArchived") === "1";
  const guestLinks = url.searchParams.get("guestLinks") === "1";
  await ensureDefaultAgentChatRunner(process.env);
  const providers = await Effect.runPromise(
    listAgentChatProvidersEffect(process.env, auth.session.orgId)
  );

  if (listRunners) {
    const hosts = await Effect.runPromise(
      listAgentChatRunnerHostsEffect({ orgId: auth.session.orgId, env: process.env })
    );
    return NextResponse.json({
      hosts: await probeAgentChatRunnerHosts(hosts),
      source: "live",
    });
  }

  if (browser || browserFrame) {
    if (!sessionId) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    try {
      if (browserFrame) {
        const frame = await fetchHostedBrowserFrame({
          orgId: auth.session.orgId,
          sessionId,
        });
        return new NextResponse(new Uint8Array(frame.bytes), {
          status: 200,
          headers: {
            "content-type": frame.mimeType,
            "cache-control": "no-store",
            "x-clawql-browser-url": frame.url ?? "",
          },
        });
      }
      const status = await readHostedBrowserStatus({
        orgId: auth.session.orgId,
        sessionId,
      });
      return NextResponse.json({ ...status, source: "live" });
    } catch (error) {
      return NextResponse.json(
        {
          available: false,
          running: false,
          url: null,
          reason: "The browser is unavailable.",
          ports: [],
          error: error instanceof Error ? error.message : "The browser is unavailable.",
        },
        { status: browserFrame ? 503 : 200 }
      );
    }
  }

  if (workspaceFiles || workspaceFile) {
    if (!sessionId) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    try {
      if (workspaceFile) {
        const file = await readAgentChatWorkspaceFile({
          orgId: auth.session.orgId,
          sessionId,
          path: workspaceFile,
        });
        return NextResponse.json({ file, source: "live" });
      }
      const files = await listAgentChatWorkspaceFiles({
        orgId: auth.session.orgId,
        sessionId,
      });
      return NextResponse.json({ files, source: "live" });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Could not read the workspace" },
        { status: 400 }
      );
    }
  }

  if (listRepos) {
    const registered = await Effect.runPromise(
      listAgentChatRegisteredRepositoriesEffect({
        orgId: auth.session.orgId,
        env: process.env,
      })
    );
    const registryRows = registered.map((row) => ({
      id: row.id,
      fullName: row.fullName,
      cloneUrl: deriveHttpsCloneUrl(row.owner, row.name, process.env),
      defaultBranch: row.defaultRef,
      baseStatus: row.baseState.status,
      setupCommand: row.setupCommand,
      checkCommand: row.checkCommand,
      includePaths: row.includePaths,
      startCommand: row.startCommand,
      mcpServers: row.mcpServers,
      skillPaths: row.skillPaths,
      skillAllowlist: row.skillAllowlist,
      source: "registry" as const,
    }));
    const discovered = await Effect.runPromise(
      listAgentChatRepositoriesEffect({ env: process.env })
    );
    const registeredNames = new Set(registryRows.map((row) => row.fullName.toLowerCase()));
    const discoverable = discovered
      .filter((row) => !registeredNames.has(row.fullName.toLowerCase()))
      .map((row) => ({ ...row, source: "github" as const }));
    return NextResponse.json({
      repositories: [...registryRows, ...discoverable],
      providers,
      source: "live",
    });
  }

  if (
    sessionId &&
    (diffScopeRaw === "turn" || diffScopeRaw === "branch" || diffScopeRaw === "unstaged")
  ) {
    const exit = await Effect.runPromiseExit(
      listAgentChatDiffEffect({
        sessionId,
        scope: diffScopeRaw,
        checkpointRef: checkpointRef || null,
        hideWhitespace,
        personOnly,
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load diff", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    return NextResponse.json({ ...exit.value, providers, source: "live" });
  }

  if (sessionId && checkpointRef) {
    const exit = await Effect.runPromiseExit(
      getAgentChatCheckpointEffect({
        sessionId,
        checkpointId: checkpointRef,
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load checkpoint", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    if (!exit.value) {
      return NextResponse.json({ error: "Checkpoint not found" }, { status: 404 });
    }
    return NextResponse.json({ checkpoint: exit.value, providers, source: "live" });
  }

  if (sessionId && guestLinks) {
    const exit = await Effect.runPromiseExit(
      listAgentChatGuestLinksEffect({
        sessionId,
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not list guest links", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    return NextResponse.json({ links: exit.value, source: "live" });
  }

  if (sessionId) {
    const reconciled = await Effect.runPromiseExit(
      reconcileOrphanAgentChatSessionsEffect({ orgId: auth.session.orgId }).pipe(
        Effect.flatMap(() => reconcileBlockedAgentChatSessionsEffect({ orgId: auth.session.orgId }))
      )
    );
    if (reconciled._tag === "Failure") {
      return NextResponse.json(
        {
          error: "Could not refresh Agent Chat session",
          detail: effectExitFailureMessage(reconciled),
        },
        { status: 500 }
      );
    }
    const exit = await Effect.runPromiseExit(
      getAgentChatSessionEffect({ id: sessionId, orgId: auth.session.orgId }).pipe(
        Effect.flatMap((session) => {
          if (!session) return Effect.succeed(null);
          // Track D4: reopen mid-turn reattaches to a remote runner without stop_turn.
          return reattachAgentChatSessionEffect({
            session,
            orgId: auth.session.orgId,
          }).pipe(
            Effect.orElseSucceed(() => session),
            Effect.flatMap((attached) =>
              noteAgentChatConsoleRestartEffect({
                session: attached,
                orgId: auth.session.orgId,
              })
            )
          );
        })
      )
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: "Could not load session", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    if (!exit.value) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ session: exit.value, providers, source: "live" });
  }

  const reconciled = await Effect.runPromiseExit(
    reconcileOrphanAgentChatSessionsEffect({ orgId: auth.session.orgId }).pipe(
      Effect.flatMap(() => reconcileBlockedAgentChatSessionsEffect({ orgId: auth.session.orgId }))
    )
  );
  if (reconciled._tag === "Failure") {
    return NextResponse.json(
      {
        error: "Could not refresh Agent Chat sessions",
        detail: effectExitFailureMessage(reconciled),
      },
      { status: 500 }
    );
  }

  const exit = await Effect.runPromiseExit(
    listAgentChatSessionsEffect({
      orgId: auth.session.orgId,
      includeArchived,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: "Could not load sessions", detail: effectExitFailureMessage(exit) },
      { status: 500 }
    );
  }
  return NextResponse.json({ sessions: exit.value, providers, source: "live" });
}

export async function POST(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    prompt?: string;
    reply?: string;
    reason?: string;
    sessionId?: string;
    providerId?: string;
    modelId?: string;
    permissionId?: string;
    decision?: "allow-once" | "reject-once";
    changeAgent?: boolean;
    argumentDigest?: string | null;
    approvalProof?: ApprovalProofInput;
    checkpointRef?: string;
    /** ADR 0021: fullName + ref only — never accept client cloneUrl (token/file SSRF). */
    repository?: { fullName?: string; ref?: string } | null;
    /** ADR 0023: registered repository id. */
    repositoryId?: string | null;
    fullName?: string;
    defaultRef?: string;
    title?: string;
    setupCommand?: string | null;
    checkCommand?: string | null;
    includePaths?: unknown;
    startCommand?: string | null;
    mcpServers?: unknown;
    skillPaths?: unknown;
    skillAllowlist?: unknown;
    command?: string;
    kind?: "setup" | "check" | "shell";
    path?: string;
    content?: string;
    previewUrl?: string;
    browserAction?: string;
    url?: string;
    port?: number;
    input?: Record<string, unknown>;
    x?: number;
    y?: number;
    frameWidth?: number;
    frameHeight?: number;
    runnerLabel?: string;
    runnerUrl?: string;
    handoff?: boolean;
    data?: string;
    cols?: number;
    rows?: number;
    afterSeq?: number;
    acpAgentName?: string;
    acpLaunchCommand?: string;
    expiresAt?: string;
    ttlHours?: number;
    linkId?: string;
  };

  const terminalAction =
    body.action === "pty_status" ||
    body.action === "pty_decide" ||
    body.action === "pty_create" ||
    body.action === "pty_attach" ||
    body.action === "pty_input" ||
    body.action === "pty_resize" ||
    body.action === "pty_read";
  const limited = enforceManagedRateLimit({
    req,
    route: terminalAction ? "agent-chat-terminal" : "agent-chat",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  if (body.action === "register_acp_agent") {
    const admin = await requireManagedAdminSession(req);
    if (!admin.ok) return admin.response;
    const exit = await Effect.runPromiseExit(
      registerAgentChatAcpAgentEffect({
        orgId: admin.session.orgId,
        name: body.acpAgentName ?? "",
        command: body.acpLaunchCommand ?? "",
        actor: admin.session.email || admin.session.userId,
        isAdmin: true,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not register ACP agent") },
        { status: 400 }
      );
    }
    return NextResponse.json({ agent: exit.value, source: "live" });
  }

  if (body.action === "create_guest_link") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const ttlHours =
      typeof body.ttlHours === "number" && Number.isFinite(body.ttlHours) ? body.ttlHours : null;
    const exit = await Effect.runPromiseExit(
      createAgentChatGuestLinkEffect({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        actorUserId: auth.session.userId,
        actor: auth.session.email || auth.session.userId,
        expiresAt: body.expiresAt ?? null,
        ttlMs: ttlHours != null ? ttlHours * 60 * 60 * 1000 : null,
      })
    );
    if (exit._tag === "Failure") {
      const first = firstEffectFailureError(exit.cause);
      const status =
        first instanceof AgentChatGuestLinkError
          ? first.status
          : first && typeof first === "object" && "status" in first
            ? Number((first as { status?: unknown }).status) || 400
            : 400;
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not create a guest link") },
        { status }
      );
    }
    return NextResponse.json({
      link: exit.value.link,
      token: exit.value.token,
      path: exit.value.path,
      source: "live",
    });
  }

  if (body.action === "revoke_guest_link") {
    if (!body.sessionId?.trim() || !body.linkId?.trim()) {
      return NextResponse.json({ error: "sessionId and linkId are required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      revokeAgentChatGuestLinkEffect({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        linkId: body.linkId.trim(),
        actorUserId: auth.session.userId,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      const first = firstEffectFailureError(exit.cause);
      const status =
        first instanceof AgentChatGuestLinkError
          ? first.status
          : first && typeof first === "object" && "status" in first
            ? Number((first as { status?: unknown }).status) || 400
            : 400;
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not revoke the guest link") },
        { status }
      );
    }
    return NextResponse.json({ link: exit.value, source: "live" });
  }

  if (body.action === "add_repository") {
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

  if (body.action === "set_repository_commands") {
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

  if (body.action === "set_repository_include_paths") {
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

  if (body.action === "set_repository_mcp") {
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

  if (
    body.action === "pty_status" ||
    body.action === "pty_decide" ||
    body.action === "pty_create" ||
    body.action === "pty_attach" ||
    body.action === "pty_input" ||
    body.action === "pty_resize" ||
    body.action === "pty_read"
  ) {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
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
      const pty = await readAgentChatTerminalScrollback({
        ...actor,
        afterSeq: body.afterSeq,
      });
      return NextResponse.json({ pty, source: "live" });
    } catch (error) {
      const forbidden =
        error instanceof Error &&
        (error.name === "AgentChatSessionForbiddenError" ||
          error.message.includes("Org admin role required"));
      const unavailable =
        error instanceof Error && error.message.includes("terminal is unavailable");
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Terminal action failed" },
        { status: forbidden ? 403 : unavailable ? 503 : 400 }
      );
    }
  }

  if (body.action === "start_dev_server") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    try {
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

  if (body.action === "hosted_browser") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const browserAction = body.browserAction?.trim() || "status";
    try {
      if (browserAction === "capture") {
        const result = await postHostedBrowserAction({
          orgId: auth.session.orgId,
          sessionId: body.sessionId.trim(),
          body: {
            action: "capture",
            x: body.x,
            y: body.y,
            frameWidth: body.frameWidth,
            frameHeight: body.frameHeight,
          },
        });
        if (result.status !== 200) {
          return NextResponse.json(result.body, { status: result.status === 503 ? 503 : 400 });
        }
        const payload = result.body as {
          capture?: {
            url: string;
            selector: string;
            html: string;
            css: string;
            pngBase64: string;
          };
        };
        if (!payload.capture?.html) {
          return NextResponse.json({ error: "Capture did not record HTML." }, { status: 400 });
        }
        const journaled = await journalHostedBrowserCapture({
          orgId: auth.session.orgId,
          sessionId: body.sessionId.trim(),
          capture: payload.capture,
        });
        return NextResponse.json({
          session: journaled.session,
          capture: journaled.capture,
          draft: formatVisualReplyDraft(journaled.capture),
          source: "live",
        });
      }
      const result = await postHostedBrowserAction({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        body: {
          action: browserAction,
          url: body.url,
          port: body.port,
          input: body.input,
        },
      });
      return NextResponse.json(result.body, {
        status: result.status === 200 ? 200 : result.status,
      });
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "The browser is unavailable." },
        { status: 503 }
      );
    }
  }

  if (body.action === "run_workspace_command" || body.action === "write_workspace_file") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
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

  if (body.action === "add_runner_host") {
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

  if (body.action === "remove_repository") {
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

  if (body.action === "ensure_repository_base") {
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

  if (body.action === "evict_repository_base") {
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

  if (body.action === "rename_session") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      renameAgentChatSessionEffect({
        sessionId: body.sessionId.trim(),
        title: body.title ?? "",
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
        actorUserId: auth.session.userId,
        isAdmin: sessionIsAdmin(auth.session),
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not rename the session") },
        { status: isSessionForbiddenExit(exit) ? 403 : 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "archive_session") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      archiveAgentChatSessionEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
        actorUserId: auth.session.userId,
        isAdmin: sessionIsAdmin(auth.session),
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not archive the session") },
        { status: isSessionForbiddenExit(exit) ? 403 : 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "delete_session") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      deleteAgentChatSessionEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
        actorUserId: auth.session.userId,
        isAdmin: sessionIsAdmin(auth.session),
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not delete the session") },
        { status: isSessionForbiddenExit(exit) ? 403 : 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "fork_session") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      forkAgentChatSessionEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
        actorUserId: auth.session.userId,
        isAdmin: sessionIsAdmin(auth.session),
        handoff: body.handoff === true,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not fork the session") },
        { status: isSessionForbiddenExit(exit) ? 403 : 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "delegate_session") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      delegateAgentChatSessionEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
        actorUserId: auth.session.userId,
        isAdmin: sessionIsAdmin(auth.session),
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not start a child thread") },
        { status: isSessionForbiddenExit(exit) ? 403 : 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "revert_turn") {
    if (!body.sessionId?.trim() || !body.checkpointRef?.trim()) {
      return NextResponse.json(
        { error: "sessionId and checkpointRef are required" },
        { status: 400 }
      );
    }
    const exit = await Effect.runPromiseExit(
      revertAgentChatTurnEffect({
        sessionId: body.sessionId.trim(),
        checkpointRef: body.checkpointRef.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not revert the turn") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "stop_turn") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      stopAgentChatTurnEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not stop the turn") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "approve_challenge") {
    if (!sessionCanApprove(auth.session)) {
      return NextResponse.json({ error: "Approver role required" }, { status: 403 });
    }
    if (!body.permissionId?.trim()) {
      return NextResponse.json({ error: "permissionId is required" }, { status: 400 });
    }
    const listed = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: auth.session.orgId, includeArchived: true })
    );
    const current = listed.find((row) => row.pendingPermission?.id === body.permissionId?.trim());
    const pending = current?.pendingPermission;
    if (!pending) {
      return NextResponse.json({ error: "No parked permission with that id" }, { status: 404 });
    }
    if (
      !isHighTierAgentChatPermission({
        prompt: pending.prompt,
        argumentsJson: pending.argumentsJson,
      })
    ) {
      return NextResponse.json(
        { error: "Passkey challenge is only issued for high-tier Agent Chat permissions" },
        { status: 400 }
      );
    }
    const changeHash = (pending.argumentDigest ?? "").trim();
    if (!changeHash) {
      return NextResponse.json(
        { error: "High-tier permission is missing an argument digest" },
        { status: 400 }
      );
    }
    const exit = await Effect.runPromiseExit(
      issueApproveChallengeEffect({
        userId: auth.session.userId,
        reviewId: pending.id,
        kind: AGENT_CHAT_PERMISSION_KIND,
        decision: "allow-once",
        changeHash,
        rpId: rpIdFromRequest(req),
        orgId: auth.session.orgId,
      })
    );
    if (exit._tag === "Failure") {
      const reason = effectExitFailureMessage(exit);
      const msg = reason.includes("no_passkey")
        ? "Register a passkey before approving"
        : "Could not issue approval challenge";
      return NextResponse.json({ error: msg, detail: reason }, { status: 403 });
    }
    return NextResponse.json({
      options: exit.value.options,
      challenge: exit.value.challenge,
      changeHash,
      argumentDigest: changeHash,
    });
  }

  if (body.action === "decide_permission") {
    if (!sessionCanApprove(auth.session)) {
      return NextResponse.json({ error: "Approver role required" }, { status: 403 });
    }
    if (
      !body.permissionId?.trim() ||
      (body.decision !== "allow-once" && body.decision !== "reject-once")
    ) {
      return NextResponse.json(
        { error: "permissionId and decision are required" },
        { status: 400 }
      );
    }

    const listed = await Effect.runPromise(
      listAgentChatSessionsEffect({ orgId: auth.session.orgId, includeArchived: true })
    );
    const current = listed.find((row) => row.pendingPermission?.id === body.permissionId?.trim());
    const pending = current?.pendingPermission;
    if (!pending) {
      return NextResponse.json({ error: "No parked permission with that id" }, { status: 404 });
    }

    let approvalProofVerified = false;
    if (
      body.decision === "allow-once" &&
      isHighTierAgentChatPermission({
        prompt: pending.prompt,
        argumentsJson: pending.argumentsJson,
      })
    ) {
      const changeHash = (pending.argumentDigest ?? "").trim();
      if (!changeHash) {
        return NextResponse.json(
          { error: "High-tier permission is missing an argument digest" },
          { status: 400 }
        );
      }
      if (isE2eApprovalProof(body.approvalProof)) {
        approvalProofVerified = true;
      } else if (isWebAuthnApprovalProof(body.approvalProof)) {
        const verifyExit = await Effect.runPromiseExit(
          verifyApproveAssertionEffect({
            userId: auth.session.userId,
            reviewId: pending.id,
            kind: AGENT_CHAT_PERMISSION_KIND,
            decision: "allow-once",
            changeHash,
            response: body.approvalProof.response,
            rpId: rpIdFromRequest(req),
            origin: originFromRequest(req),
            orgId: auth.session.orgId,
          })
        );
        if (verifyExit._tag === "Failure") {
          return NextResponse.json(
            { error: "Passkey assertion failed", detail: "webauthn_verify_failed" },
            { status: 403 }
          );
        }
        approvalProofVerified = true;
      } else {
        return NextResponse.json(
          {
            error:
              "Passkey required — request an approve_challenge and submit a WebAuthn assertion",
          },
          { status: 403 }
        );
      }
    }

    const exit = await Effect.runPromiseExit(
      decideAgentChatPermissionEffect({
        permissionId: body.permissionId.trim(),
        decision: body.decision,
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
        argumentDigest: body.argumentDigest ?? pending.argumentDigest,
        approvalProof: isWebAuthnApprovalProof(body.approvalProof)
          ? { method: "webauthn", response: body.approvalProof.response }
          : null,
        approvalProofVerified,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Decision failed") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "open_pull_request") {
    if (!sessionCanApprove(auth.session)) {
      return NextResponse.json({ error: "Approver role required" }, { status: 403 });
    }
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      requestOpenAgentChatPullRequestEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not park pull request approval") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "watch_pull_request") {
    if (!body.sessionId?.trim()) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const exit = await Effect.runPromiseExit(
      watchAgentChatPullRequestChecksEffect({
        sessionId: body.sessionId.trim(),
        orgId: auth.session.orgId,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(exit, "Could not read pull request checks") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: exit.value, source: "live" });
  }

  if (body.action === "record_local_reply") {
    if (!body.sessionId?.trim() || !body.reply?.trim()) {
      return NextResponse.json({ error: "sessionId and reply are required" }, { status: 400 });
    }
    const recorded = await Effect.runPromiseExit(
      recordBrowserLocalReplyEffect({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        reply: body.reply,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (recorded._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(recorded, "Could not record the local reply") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: recorded.value, source: "live" });
  }

  if (body.action === "record_local_failure") {
    if (!body.sessionId?.trim() || !body.reason?.trim()) {
      return NextResponse.json({ error: "sessionId and reason are required" }, { status: 400 });
    }
    const recorded = await Effect.runPromiseExit(
      recordBrowserLocalFailureEffect({
        orgId: auth.session.orgId,
        sessionId: body.sessionId.trim(),
        reason: body.reason,
        actor: auth.session.email || auth.session.userId,
      })
    );
    if (recorded._tag === "Failure") {
      return NextResponse.json(
        { error: effectExitFailureMessage(recorded, "Could not record the local failure") },
        { status: 400 }
      );
    }
    return NextResponse.json({ session: recorded.value, source: "live" });
  }

  const repository = normalizeRepositoryInput(
    body.repository?.fullName
      ? {
          fullName: body.repository.fullName,
          ref: body.repository.ref ?? null,
        }
      : null,
    { env: process.env }
  );

  const exit = await Effect.runPromiseExit(
    sendAgentChatTurnEffect({
      prompt: body.prompt ?? "",
      sessionId: body.sessionId,
      providerId: body.providerId,
      modelId: body.modelId,
      orgId: auth.session.orgId,
      actor: auth.session.email || auth.session.userId,
      actorUserId: auth.session.userId,
      detach: true,
      changeAgent: body.changeAgent === true,
      repository,
      repositoryId: body.repositoryId?.trim() || null,
    })
  );
  if (exit._tag === "Failure") {
    return NextResponse.json(
      { error: effectExitFailureMessage(exit, "Could not send message") },
      { status: 400 }
    );
  }
  return NextResponse.json({
    session: exit.value,
    source: "live",
    browserComplete: takeBrowserLocalComplete(exit.value.id),
  });
}
