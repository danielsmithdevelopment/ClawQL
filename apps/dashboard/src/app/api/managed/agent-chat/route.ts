import { Effect } from "effect";
import { NextResponse } from "next/server";

import { requireManagedOrgSession, sessionIsAdmin } from "@/lib/api-auth";
import { isManagedConsole } from "@/lib/console-surface";
import { effectExitFailureMessage, firstEffectFailureError } from "@/lib/effect-exit-message";
import {
  filterAgentChatSessionsForActorEffect,
  isAgentChatSessionForbiddenError,
  loadAuthorizedAgentChatSessionEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import { getAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { listAgentChatGuestLinksEffect } from "@/lib/managed/live/agent-chat-guest-links";
import { listAgentChatDiffEffect } from "@/lib/managed/live/agent-chat-diff-modes";
import {
  deriveHttpsCloneUrl,
  listAgentChatRepositoriesEffect,
} from "@/lib/managed/live/agent-chat-provision";
import { listAgentChatRegisteredRepositoriesEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import { ensureDefaultAgentChatRunner } from "@/lib/managed/live/agent-chat-default-runner";
import {
  browseAgentChatWorkspaceFiles,
  readAgentChatWorkspaceFile,
} from "@/lib/managed/live/agent-chat-workspace-tools";
import { RunnerControlError } from "@/lib/managed/live/agent-chat-runner-control";
import {
  readHostedAgentChatPreviewFrame,
  readHostedAgentChatPreviewStatus,
} from "@/lib/managed/live/agent-chat-runner-preview";
import {
  fetchHostedBrowserFrame,
  readHostedBrowserStatus,
} from "@/lib/managed/live/agent-chat-hosted-browser";
import {
  expireRunnerCommandsForSessionEffect,
  sweepExpiredRunnerCommandsEffect,
} from "@/lib/managed/live/runner-channel";
import {
  listAgentChatProvidersEffect,
  noteAgentChatConsoleRestartEffect,
  reattachAgentChatSessionEffect,
  reconcileBlockedAgentChatSessionsEffect,
  reconcileOrphanAgentChatSessionsEffect,
} from "@/lib/managed/live/agent-chat-turn";
import {
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
} from "@/lib/managed/live/agent-session-journal";
import { peekBrowserLocalCompleteOrNullEffect } from "@/lib/managed/live/agent-chat-browser-local";
import {
  AGENT_CHAT_POST_HANDLERS,
  resolveAgentChatPostHandler,
  type AgentChatPostBody,
} from "@/lib/managed/agent-chat-actions";
import { enforceManagedRateLimitAsync } from "@/lib/managed/rate-limit";
import {
  HostedExecutionBlockedError,
  hostedExecutionBlockedBody,
  isHostedExecutionBlocked,
} from "@/lib/managed/live/hosted-execution-guard";
import { HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS } from "./hosted-execution-blocked-actions";

export const runtime = "nodejs";

function hostedExecutionBlockedResponse(): NextResponse {
  return NextResponse.json(hostedExecutionBlockedBody(), { status: 409 });
}

function hostExecutionFlag(): boolean {
  return !isHostedExecutionBlocked(process.env);
}

function managedOnly(): NextResponse | null {
  if (!isManagedConsole()) {
    return NextResponse.json({ error: "Managed console only" }, { status: 404 });
  }
  return null;
}

async function authorizeSessionForGet(input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actorUserId: string;
  readonly isAdmin: boolean;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly response: NextResponse }> {
  const exit = await Effect.runPromiseExit(
    loadAuthorizedAgentChatSessionEffect({
      sessionId: input.sessionId,
      orgId: input.orgId,
      actorUserId: input.actorUserId,
      isAdmin: input.isAdmin,
    })
  );
  if (exit._tag === "Failure") {
    const first = firstEffectFailureError(exit.cause);
    if (isAgentChatSessionForbiddenError(first)) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: effectExitFailureMessage(exit, "Forbidden") },
          { status: 403 }
        ),
      };
    }
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Could not load session", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      ),
    };
  }
  if (!exit.value) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Session not found" }, { status: 404 }),
    };
  }
  return { ok: true };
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
  const workspaceFiles = url.searchParams.get("workspaceFiles") === "1";
  const workspaceFile = url.searchParams.get("workspaceFile")?.trim();
  const browser = url.searchParams.get("browser") === "1";
  const browserFrame = url.searchParams.get("browserFrame") === "1";
  const includeArchived = url.searchParams.get("includeArchived") === "1";
  const guestLinks = url.searchParams.get("guestLinks") === "1";
  const hostedBlocked = isHostedExecutionBlocked(process.env);
  await ensureDefaultAgentChatRunner(process.env);
  const providers = await Effect.runPromise(
    listAgentChatProvidersEffect(process.env, auth.session.orgId, auth.session.userId)
  );

  const isAdmin = sessionIsAdmin(auth.session);
  const checkSessionAccess = (targetSessionId: string) =>
    authorizeSessionForGet({
      sessionId: targetSessionId,
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
      isAdmin,
    });

  if (browser || browserFrame) {
    if (!sessionId) {
      return NextResponse.json({ error: "sessionId is required" }, { status: 400 });
    }
    const allowed = await checkSessionAccess(sessionId);
    if (!allowed.ok) return allowed.response;
    try {
      if (hostedBlocked) {
        if (browserFrame) {
          const ifNoneMatch =
            req.headers.get("if-none-match") ?? url.searchParams.get("ifNoneMatch");
          const result = await readHostedAgentChatPreviewFrame({
            orgId: auth.session.orgId,
            sessionId,
            actorUserId: auth.session.userId,
            isAdmin,
            ifNoneMatch,
          });
          if (result.kind === "not_modified") {
            return new NextResponse(null, {
              status: 304,
              headers: {
                "cache-control": "no-store",
                etag: `"${result.sha256}"`,
                "x-clawql-browser-url": result.url ?? "",
                "x-clawql-preview-seq": String(result.frameSeq),
              },
            });
          }
          return new NextResponse(new Uint8Array(result.frame.bytes), {
            status: 200,
            headers: {
              "content-type": result.frame.mimeType,
              "x-content-type-options": "nosniff",
              "cache-control": "no-store",
              etag: `"${result.frame.sha256}"`,
              "x-clawql-browser-url": result.frame.url ?? "",
              "x-clawql-preview-seq": String(result.frame.frameSeq),
            },
          });
        }
        const status = await readHostedAgentChatPreviewStatus({
          orgId: auth.session.orgId,
          sessionId,
          actorUserId: auth.session.userId,
          isAdmin,
        });
        return NextResponse.json({ ...status, source: "live" });
      }
      if (browserFrame) {
        const frame = await fetchHostedBrowserFrame({
          orgId: auth.session.orgId,
          sessionId,
        });
        return new NextResponse(new Uint8Array(frame.bytes), {
          status: 200,
          headers: {
            "content-type": frame.mimeType,
            "x-content-type-options": "nosniff",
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
      if (error instanceof RunnerControlError) {
        return NextResponse.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          { status: error.status }
        );
      }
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
    const allowed = await checkSessionAccess(sessionId);
    if (!allowed.ok) return allowed.response;
    try {
      if (workspaceFile) {
        const file = await readAgentChatWorkspaceFile({
          orgId: auth.session.orgId,
          sessionId,
          path: workspaceFile,
          actorUserId: auth.session.userId,
        });
        return NextResponse.json({ file, source: "live" });
      }
      const dir = url.searchParams.get("dir")?.trim() || undefined;
      const query = url.searchParams.get("query")?.trim() || undefined;
      const listing = await browseAgentChatWorkspaceFiles({
        orgId: auth.session.orgId,
        sessionId,
        dir,
        query,
        actorUserId: auth.session.userId,
      });
      return NextResponse.json({
        files: listing.paths,
        directories: listing.directories,
        dir: listing.dir,
        query: listing.query,
        truncated: listing.truncated,
        totalSeen: listing.totalSeen,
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
      listAgentChatRepositoriesEffect({
        orgId: auth.session.orgId,
        env: process.env,
      })
    );
    const registeredNames = new Set(registryRows.map((row) => row.fullName.toLowerCase()));
    const discoverable = discovered.repositories
      .filter((row) => !registeredNames.has(row.fullName.toLowerCase()))
      .map((row) => ({ ...row, source: "github" as const }));
    return NextResponse.json({
      repositories: [...registryRows, ...discoverable],
      reason: discovered.reason,
      providers,
      hostExecution: hostExecutionFlag(),
      source: "live",
    });
  }

  if (
    sessionId &&
    (diffScopeRaw === "turn" || diffScopeRaw === "branch" || diffScopeRaw === "unstaged")
  ) {
    const allowed = await checkSessionAccess(sessionId);
    if (!allowed.ok) return allowed.response;
    const exit = await Effect.runPromiseExit(
      listAgentChatDiffEffect({
        sessionId,
        scope: diffScopeRaw,
        checkpointRef: checkpointRef || null,
        hideWhitespace,
        personOnly,
        orgId: auth.session.orgId,
        actorUserId: auth.session.userId,
      })
    );
    if (exit._tag === "Failure") {
      const first = firstEffectFailureError(exit.cause);
      if (first instanceof HostedExecutionBlockedError) {
        return hostedExecutionBlockedResponse();
      }
      if (first instanceof RunnerControlError) {
        return NextResponse.json(
          { error: first.message, ...(first.code ? { code: first.code } : {}) },
          { status: first.status }
        );
      }
      return NextResponse.json(
        { error: "Could not load diff", detail: effectExitFailureMessage(exit) },
        { status: 500 }
      );
    }
    return NextResponse.json({
      ...exit.value,
      providers,
      hostExecution: hostExecutionFlag(),
      source: "live",
    });
  }

  if (sessionId && checkpointRef) {
    const allowed = await checkSessionAccess(sessionId);
    if (!allowed.ok) return allowed.response;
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
    return NextResponse.json({
      checkpoint: exit.value,
      providers,
      hostExecution: hostExecutionFlag(),
      source: "live",
    });
  }

  if (sessionId && guestLinks) {
    const allowed = await checkSessionAccess(sessionId);
    if (!allowed.ok) return allowed.response;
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
    return NextResponse.json({
      links: exit.value,
      hostExecution: hostExecutionFlag(),
      source: "live",
    });
  }

  if (sessionId) {
    const allowed = await checkSessionAccess(sessionId);
    if (!allowed.ok) return allowed.response;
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
    const loaded = exit.value;
    const expired = await Effect.runPromise(
      expireRunnerCommandsForSessionEffect({
        orgId: auth.session.orgId,
        session: loaded,
      })
    ).catch(() => loaded);
    const browserComplete = await Effect.runPromise(
      peekBrowserLocalCompleteOrNullEffect({
        orgId: auth.session.orgId,
        sessionId: expired.id,
        actorUserId: auth.session.userId,
      })
    );
    return NextResponse.json({
      session: expired,
      providers,
      hostExecution: hostExecutionFlag(),
      browserComplete,
      source: "live",
    });
  }

  const reconciled = await Effect.runPromiseExit(
    reconcileOrphanAgentChatSessionsEffect({ orgId: auth.session.orgId }).pipe(
      Effect.flatMap(() => reconcileBlockedAgentChatSessionsEffect({ orgId: auth.session.orgId })),
      Effect.tap(() =>
        sweepExpiredRunnerCommandsEffect({ orgId: auth.session.orgId }).pipe(
          Effect.orElseSucceed(() => undefined)
        )
      )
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
  const visible = await Effect.runPromise(
    filterAgentChatSessionsForActorEffect({
      sessions: exit.value,
      orgId: auth.session.orgId,
      actorUserId: auth.session.userId,
      isAdmin,
    })
  );
  return NextResponse.json({
    sessions: visible,
    providers,
    hostExecution: hostExecutionFlag(),
    source: "live",
  });
}

export async function POST(req: Request) {
  const denied = managedOnly();
  if (denied) return denied;
  const auth = await requireManagedOrgSession(req);
  if (!auth.ok) return auth.response;

  const body = (await req.json().catch(() => ({}))) as AgentChatPostBody;

  if (
    isHostedExecutionBlocked(process.env) &&
    typeof body.action === "string" &&
    (HOSTED_EXECUTION_BLOCKED_ROUTE_ACTIONS.postActions as readonly string[]).includes(body.action)
  ) {
    return hostedExecutionBlockedResponse();
  }

  const terminalAction =
    body.action === "pty_status" ||
    body.action === "pty_decide" ||
    body.action === "pty_create" ||
    body.action === "pty_attach" ||
    body.action === "pty_input" ||
    body.action === "pty_resize" ||
    body.action === "pty_read" ||
    body.action === "pty_close";
  const previewAction = body.action === "hosted_browser" || body.action === "start_dev_server";
  const limited = await enforceManagedRateLimitAsync({
    req,
    route: terminalAction
      ? "agent-chat-terminal"
      : previewAction
        ? "agent-chat-preview"
        : "agent-chat",
    userId: auth.session.userId,
  });
  if (limited) return limited;

  if (
    typeof body.action === "string" &&
    body.action.trim() &&
    !Object.hasOwn(AGENT_CHAT_POST_HANDLERS, body.action)
  ) {
    return NextResponse.json({ error: "unsupported_action" }, { status: 400 });
  }

  const handler = resolveAgentChatPostHandler(body.action, AGENT_CHAT_POST_HANDLERS);
  return handler({ req, auth, body });
}
