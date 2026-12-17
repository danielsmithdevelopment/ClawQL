/**
 * Cloud Agent Chat turn.
 * Starts Cursor's official `agent acp` binary when it is installed.
 * Missing CLIs become a blocked session. No made-up agent reply.
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  AgentClientProtocol,
  makeAgentClientProtocolLayer,
  type AcpPermissionOutcome,
} from "clawql-agents";
import { Effect } from "effect";

import {
  cursorAcpBinary,
  launchBlockReason,
  listOfficialCodingAgentsEffect,
} from "@/lib/managed/live/agent-chat-inventory";
import {
  completeLocalChat,
  probeLocalModelProviderEffect,
  type AgentChatProvider,
} from "@/lib/managed/live/agent-chat-local";
import {
  permissionTimeoutMs,
  resolveAgentPermission,
  waitForAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { appendManagedAuditRuntimeEffect } from "@/lib/managed/live/impersonation";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";

const PROMPT_LIMIT = 8_000;

function titleFromPrompt(prompt: string): string {
  const line = prompt.trim().split(/\s+/).slice(0, 8).join(" ");
  return line.length > 0 ? line : "Agent Chat session";
}

function permissionPrompt(params: Record<string, unknown> | undefined): string {
  if (!params) return "The coding agent asked for permission.";
  const tool = params.toolCall ?? params.tool ?? params.title ?? params.reason;
  if (typeof tool === "string" && tool.trim()) return tool.trim();
  if (tool && typeof tool === "object" && "title" in tool) {
    const title = (tool as { title?: unknown }).title;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return "The coding agent asked for permission.";
}

async function saveSession(
  orgId: string | null | undefined,
  env: NodeJS.ProcessEnv,
  session: AgentChatSession,
): Promise<AgentChatSession> {
  return Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId,
      env,
      mutate: (sessions) => ({
        sessions: replaceAgentChatSession(sessions, session),
        result: session,
      }),
    }),
  );
}

async function audit(
  orgId: string,
  actor: string,
  action: string,
  outcome: string,
  tone: "ok" | "warn" | "danger",
): Promise<void> {
  await Effect.runPromise(
    appendManagedAuditRuntimeEffect({
      orgId,
      actor,
      action,
      outcome,
      tone,
    }),
  ).catch(() => undefined);
}

export const listAgentChatProvidersEffect = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<readonly AgentChatProvider[]> =>
  Effect.gen(function* () {
    const local = yield* probeLocalModelProviderEffect(env);
    const agents = yield* listOfficialCodingAgentsEffect(env);
    const coding = agents.map((agent) => {
      const ready =
        agent.id === "cursor" &&
        Boolean(agent.resolvedPath?.endsWith("/agent") || agent.resolvedPath?.endsWith("\\agent"));
      return {
        id: agent.id,
        label: agent.label,
        kind: "coding-agent" as const,
        available: ready,
        models: ready ? ["Cursor default"] : [],
        reason: ready
          ? null
          : agent.present
            ? `${agent.label} is installed, but this console cannot start it yet.`
            : `${agent.label} is not installed on this server.`,
      };
    });
    return [local, ...coding];
  });

function historyForLocal(
  session: AgentChatSession,
): { role: "user" | "assistant"; content: string }[] {
  return session.messages
    .filter((message) => message.role === "operator" || message.role === "agent")
    .map((message) => ({
      role: message.role === "operator" ? ("user" as const) : ("assistant" as const),
      content: message.text,
    }));
}

export const sendAgentChatTurnEffect = (input: {
  readonly prompt: string;
  readonly sessionId?: string | null;
  readonly providerId?: string | null;
  readonly modelId?: string | null;
  readonly orgId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const prompt = input.prompt.trim();
    if (!prompt) {
      return yield* Effect.fail(new Error("Message is required"));
    }
    if (prompt.length > PROMPT_LIMIT) {
      return yield* Effect.fail(new Error("Message is too long"));
    }
    const providerId = input.providerId?.trim() || "";
    const modelId = input.modelId?.trim() || "";
    if (!providerId || !modelId) {
      return yield* Effect.fail(
        new Error("Choose who you are talking to and which model before sending."),
      );
    }
    const providers = yield* listAgentChatProvidersEffect(env);
    const provider = providers.find((row) => row.id === providerId);
    if (!provider) {
      return yield* Effect.fail(new Error("Unknown provider"));
    }
    if (!provider.available || !provider.models.includes(modelId)) {
      return yield* Effect.fail(
        new Error(provider.reason ?? "That model is not available."),
      );
    }

    const existing = input.sessionId
      ? yield* getAgentChatSessionEffect({
          id: input.sessionId,
          orgId: input.orgId,
          env,
        })
      : null;
    if (input.sessionId && !existing) {
      return yield* Effect.fail(new Error("Session not found"));
    }

    let session =
      existing ??
      createAgentChatSession({
        title: titleFromPrompt(prompt),
        codingAgent: provider.kind === "coding-agent" ? provider.label : null,
        providerId: provider.id,
        providerLabel: provider.label,
        modelId,
      });
    session = {
      ...session,
      providerId: provider.id,
      providerLabel: provider.label,
      modelId,
      codingAgent: provider.kind === "coding-agent" ? provider.label : session.codingAgent,
    };
    session = appendAgentChatMessage(session, "operator", prompt);

    if (provider.kind === "local") {
      session = {
        ...session,
        status: "running",
        reason: null,
        updatedAt: new Date().toISOString(),
      };
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, session),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const reply = yield* Effect.tryPromise({
        try: () =>
          completeLocalChat({
            model: modelId,
            messages: historyForLocal(session),
            env,
          }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const finished = {
        ...appendAgentChatMessage(session, "agent", reply),
        status: "idle" as const,
        reason: null,
        pendingPermission: null,
      };
      yield* Effect.promise(() =>
        audit(
          input.orgId,
          input.actor,
          "agent_chat.local_turn",
          `${provider.label} · ${modelId}`,
          "ok",
        ),
      );
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, finished),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const agents = yield* listOfficialCodingAgentsEffect(env);
    const block = launchBlockReason(agents);

    if (block) {
      session = {
        ...appendAgentChatMessage(session, "system", block),
        status: "blocked",
        reason: block,
        codingAgent: null,
        pendingPermission: null,
      };
      const saved = yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, session),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.blocked", block, "warn"),
      );
      return saved;
    }

    const binary = cursorAcpBinary(agents);
    const command = binary?.resolvedPath;
    if (!command || !(command.endsWith("/agent") || command.endsWith("\\agent"))) {
      const reason =
        "Cursor's official agent binary is not available. This console did not start another CLI.";
      session = {
        ...appendAgentChatMessage(session, "system", reason),
        status: "blocked",
        reason,
        pendingPermission: null,
      };
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, session),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    session = {
      ...session,
      status: "running",
      reason: null,
      codingAgent: "Cursor",
      pendingPermission: null,
      updatedAt: new Date().toISOString(),
    };
    yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const workspace = yield* resolveManagedStorePathEffect({
      orgId: input.orgId,
      segments: ["Dashboard", "agent-workspaces", session.id],
      env,
    }).pipe(Effect.mapError((e) => new Error(e.detail ?? e.reason)));
    yield* Effect.tryPromise({
      try: () => mkdir(workspace, { recursive: true }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });

    const chunks: string[] = [];
    const sessionIdForPermission = session.id;

    const layer = makeAgentClientProtocolLayer({
      command,
      args: ["acp"],
      cwd: workspace,
      clientInfo: { name: "clawql-cloud-agent-chat", version: "0.1.0" },
      handlers: {
        onUpdate: (update) => {
          const text = update.content?.text;
          if (typeof text === "string" && text.length > 0) chunks.push(text);
        },
        onPermission: async (request) => {
          const permissionId = `perm_${sessionIdForPermission}_${String(request.id)}`;
          const parked = await Effect.runPromise(
            getAgentChatSessionEffect({
              id: sessionIdForPermission,
              orgId: input.orgId,
              env,
            }),
          );
          if (parked) {
            await saveSession(input.orgId, env, {
              ...parked,
              status: "waiting_approval",
              pendingPermission: {
                id: permissionId,
                prompt: permissionPrompt(request.params),
                createdAt: new Date().toISOString(),
              },
              updatedAt: new Date().toISOString(),
            });
            await audit(
              input.orgId,
              input.actor,
              "agent_chat.permission_parked",
              permissionId,
              "warn",
            );
          }
          const outcome = await waitForAgentPermission(
            permissionId,
            permissionTimeoutMs(env),
          );
          const after = await Effect.runPromise(
            getAgentChatSessionEffect({
              id: sessionIdForPermission,
              orgId: input.orgId,
              env,
            }),
          );
          if (after?.pendingPermission?.id === permissionId) {
            await saveSession(input.orgId, env, {
              ...after,
              status: "running",
              pendingPermission: null,
              updatedAt: new Date().toISOString(),
            });
          }
          return outcome;
        },
      },
    });

    const turn = yield* Effect.tryPromise({
      try: async () => {
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const acp = yield* AgentClientProtocol;
            const init = yield* acp.initialize();
            const methods = init.authMethods ?? [];
            if (methods.some((method) => method.id === "cursor_login")) {
              yield* acp.authenticate("cursor_login");
            }
            const created = yield* acp.newSession({ cwd: workspace });
            const prompted = yield* acp.prompt({
              sessionId: created.sessionId,
              prompt: [{ type: "text", text: prompt }],
            });
            yield* acp.close();
            return prompted;
          }).pipe(
            Effect.provide(layer),
            Effect.timeout("90 seconds"),
          ),
        );
        return result;
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.catch((error) =>
        Effect.succeed({ failed: true as const, message: error.message }),
      ),
    );

    const latest =
      (yield* getAgentChatSessionEffect({
        id: session.id,
        orgId: input.orgId,
        env,
      })) ?? session;

    if ("failed" in turn) {
      const reason = `The coding agent did not finish: ${turn.message}`;
      const blocked = {
        ...appendAgentChatMessage(latest, "system", reason),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
      };
      yield* Effect.promise(() =>
        audit(input.orgId, input.actor, "agent_chat.turn_failed", reason, "danger"),
      );
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const reply = chunks.join("").trim();
    const finished = {
      ...appendAgentChatMessage(
        latest,
        reply ? "agent" : "system",
        reply || "The coding agent finished without a text reply.",
      ),
      status: "idle" as const,
      reason: null,
      pendingPermission: null,
    };
    yield* Effect.promise(() =>
      audit(input.orgId, input.actor, "agent_chat.turn", finished.id, "ok"),
    );
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, finished),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const decideAgentChatPermissionEffect = (input: {
  readonly permissionId: string;
  readonly decision: "allow-once" | "reject-once";
  readonly orgId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const outcome: AcpPermissionOutcome = {
      outcome: "selected",
      optionId: input.decision,
    };

    const resumed = resolveAgentPermission(input.permissionId, outcome);

    const updated = yield* mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env,
      mutate: (rows) => {
        const current = rows.find((row) => row.pendingPermission?.id === input.permissionId);
        if (!current || !current.pendingPermission) {
          throw new Error("No parked permission with that id");
        }
        const nextStatus = resumed
          ? "running"
          : current.codingAgent
            ? "idle"
            : "blocked";
        const decided = appendAgentChatMessage(
          {
            ...current,
            status: nextStatus,
            reason: resumed
              ? null
              : (current.reason ??
                "The coding agent is no longer waiting on this permission."),
            pendingPermission: null,
            updatedAt: new Date().toISOString(),
          },
          "system",
          input.decision === "allow-once"
            ? "A person allowed this action once."
            : "A person rejected this action.",
        );
        return {
          sessions: replaceAgentChatSession(rows, decided),
          result: decided,
        };
      },
    });
    yield* Effect.promise(() =>
      audit(
        input.orgId,
        input.actor,
        "agent_chat.permission_decided",
        `${input.permissionId}:${input.decision}`,
        input.decision === "allow-once" ? "ok" : "warn",
      ),
    );
    return updated;
  });

export function agentWorkspaceHint(home: string, sessionId: string): string {
  return join(home, "Dashboard", "agent-workspaces", sessionId);
}
