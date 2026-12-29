/**
 * Agent Chat orphan, blocked, restart, reattach, and envelope apply.
 */
import { type SessionEnvelope } from "clawql-agents";
import { Effect } from "effect";

import {
  attachConsoleRunnerSessionEffect,
  postRemoteRunnerControlEffect,
  resolveAgentChatRunnerHostEffect,
  type AgentChatRunnerHostBinding,
} from "@/lib/managed/live/agent-chat-runner-host";
import {
  continuityJournalAlreadyRecorded,
  evaluateSessionContinuityEffect,
} from "@/lib/managed/live/agent-chat-continuity";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import {
  gatewayTaintLabelsFromText,
  policyDecisionForAcpToolActivity,
} from "@/lib/managed/live/agent-chat-mcp-inject";
import { setCloudTurnStopRequestedEffect } from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import { hasLiveTurn, requestLiveStop } from "@/lib/managed/live/agent-chat-runtime";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  normalizeAgentChatChange,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import { audit, auditOrKeep, savedAuditId, saveSession } from "./save";
import { enqueueHostedRunnerControlEffect } from "./hosted-runner-turn";
import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";

export function withRunnerHost(
  session: AgentChatSession,
  host: AgentChatRunnerHostBinding
): AgentChatSession {
  return {
    ...session,
    runnerKind: host.runnerKind,
    hostLabel: host.hostLabel,
  };
}

/**
 * A computer cannot say that a rule allowed or refused something, or that an
 * audit record exists. Only what the gateway wrote in the tool result counts.
 */
function gatewayGovernanceForRunnerRow(
  session: AgentChatSession,
  event: { readonly kind: string; readonly detail: string }
): Pick<AgentChatSession["activity"][number], "policyDecision" | "taintLabels" | "wormEntryId"> {
  const attached = session.activity.findLast((row) =>
    /^Ontologiql (tools|MCP) (attached|not attached|skipped)$/.test(row.title)
  );
  const mcpAttached =
    event.kind === "tool" && /^Ontologiql (tools|MCP) attached$/.test(attached?.title ?? "");
  return {
    policyDecision: policyDecisionForAcpToolActivity({ mcpAttached, detail: event.detail }),
    taintLabels: mcpAttached ? gatewayTaintLabelsFromText(event.detail) : null,
    wormEntryId: null,
  };
}

/** Older runners sent the full path. A customer's folder locations are never kept. */
function folderNameOnly(value: string): string | null {
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
}

export function applyRunnerEnvelopeToSession(
  session: AgentChatSession,
  envelope: SessionEnvelope
): AgentChatSession {
  if (envelope.direction !== "runner_to_console") return session;
  const event = envelope.event;
  switch (event.type) {
    case "session.started":
      return {
        ...session,
        runnerKind: event.runnerKind,
        hostLabel: event.hostLabel,
        codingAgent: event.codingAgent ?? session.codingAgent,
        workspaceLabel: session.runnerId
          ? folderNameOnly(session.workspaceLabel ?? event.workspaceRoot)
          : (session.workspaceLabel ?? event.workspaceRoot),
        updatedAt: envelope.at,
      };
    case "session.status":
      return {
        ...session,
        status: event.status,
        reason: event.reason,
        ...(event.status === "idle" || event.status === "done" || event.status === "blocked"
          ? { pendingTurnSources: null }
          : {}),
        updatedAt: envelope.at,
      };
    case "message.append": {
      if (session.messages.some((message) => message.id === event.id)) {
        return { ...session, updatedAt: envelope.at };
      }
      const attachSources =
        event.role === "agent" &&
        session.pendingTurnSources &&
        session.pendingTurnSources.length > 0
          ? session.pendingTurnSources
          : undefined;
      const appended = appendAgentChatMessage(
        session,
        event.role,
        event.text,
        attachSources ? { sources: attachSources } : undefined
      );
      const last = appended.messages[appended.messages.length - 1];
      return {
        ...appended,
        messages: last
          ? [...appended.messages.slice(0, -1), { ...last, id: event.id }]
          : appended.messages,
        ...(attachSources ? { pendingTurnSources: null } : {}),
        updatedAt: envelope.at,
      };
    }
    case "activity.append":
      return {
        ...appendAgentChatActivity(session, event.kind, event.title, event.detail, {
          ...gatewayGovernanceForRunnerRow(session, event),
          checkpointRef: event.checkpointRef,
        }),
        updatedAt: envelope.at,
      };
    case "change.remove":
      return {
        ...session,
        changes: (session.changes ?? []).filter((row) => row.path !== event.path),
        updatedAt: envelope.at,
      };
    case "checkpoint.created":
      return {
        ...session,
        checkpointRef: event.checkpointId,
        updatedAt: envelope.at,
      };
    case "change.upsert": {
      // Protocol v1 carries path/status/diff only; C2 fields default via normalize.
      const nextChange = normalizeAgentChatChange({
        path: event.path,
        status: event.status,
        diff: event.diff,
        authoredBy: "agent",
      });
      const without = (session.changes ?? []).filter((row) => row.path !== event.path);
      return {
        ...session,
        changes: [...without, nextChange],
        updatedAt: envelope.at,
      };
    }
    case "permission.request":
      return {
        ...session,
        status: "waiting_approval",
        pendingPermission: {
          id: event.permissionId,
          prompt: event.prompt,
          createdAt: envelope.at,
          argumentDigest: event.argumentDigest,
          wormEntryId: event.wormEntryId,
          argumentsJson: event.argumentsJson ?? null,
          decision: null,
          decidedBy: null,
          decidedAt: null,
        },
        updatedAt: envelope.at,
      };
    case "session.error":
      return {
        ...appendAgentChatActivity(
          appendAgentChatMessage(session, "system", event.message),
          "status",
          "Turn blocked",
          event.message,
          {
            policyDecision: { outcome: "blocked", ruleId: AGENT_CHAT_RULE.turnBlocked },
          }
        ),
        status: "blocked",
        reason: event.message,
        updatedAt: envelope.at,
      };
    case "git.config_refused":
      return {
        ...session,
        pendingGitConfigChange: {
          reason: event.reason,
          pendingConfigHash: event.pendingConfigHash,
          changedSettings: event.changedSettings.map((item) => ({
            key: item.key,
            before: item.before,
            after: item.after,
          })),
          detectedAt: envelope.at,
        },
        updatedAt: envelope.at,
      };
    case "git.config_cleared":
      return {
        ...session,
        pendingGitConfigChange: null,
        updatedAt: envelope.at,
      };
    case "session.heartbeat":
      return session;
    default:
      return session;
  }
}

/**
 * A journal row can stay `working` after the process that owned the turn is
 * gone. List/get must name whether the runner still has the agent process.
 * Decision durability is not process survival.
 */
export const reconcileOrphanAgentChatSessionsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    for (const session of sessions) {
      const continuity = yield* evaluateSessionContinuityEffect({
        session,
        orgId: input.orgId,
        env,
        fetchImpl: input.fetchImpl,
      });
      if (!continuity.needed || !continuity.reason) continue;
      // The turn may have finished since this row was read. Its result wins.
      const saveIfUnchanged = (next: AgentChatSession) =>
        Effect.tryPromise({
          try: () =>
            saveSession(input.orgId, env, next, false, undefined, (current) =>
              current.status === session.status &&
              current.updatedAt === session.updatedAt &&
              !hasLiveTurn(session.id)
                ? next
                : current
            ),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      if (continuity.keepWorking) {
        if (continuityJournalAlreadyRecorded(session, continuity.reason)) continue;
        let next = appendAgentChatMessage(session, "system", continuity.reason);
        for (const envelope of continuity.envelopes) {
          next = applyRunnerEnvelopeToSession(next, envelope);
        }
        if (next.status !== "working" && next.status !== "waiting_approval") {
          // Attach caught the turn up; keep the runner status and the sentence.
        } else {
          next = {
            ...next,
            status: next.status === "waiting_approval" ? "waiting_approval" : "working",
            reason: next.status === "waiting_approval" ? next.reason : null,
          };
        }
        yield* saveIfUnchanged(next);
        continue;
      }
      const already = continuityJournalAlreadyRecorded(session, continuity.reason);
      const noted = already
        ? session
        : appendAgentChatMessage(session, "system", continuity.reason);
      const next = {
        ...noted,
        status: "blocked" as const,
        reason: session.reason ?? continuity.reason,
        updatedAt: new Date().toISOString(),
      };
      yield* saveIfUnchanged(next);
    }
  });

const CONSOLE_STARTED_AT = new Date().toISOString();

/**
 * A blocked thread must have a work-log row a reviewer can open. Older journals
 * stored the reason only on the thread.
 */
export const reconcileBlockedAgentChatSessionsEffect = (input: {
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const sessions = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    for (const session of sessions) {
      if (session.status !== "blocked" || !session.reason) continue;
      if (session.activity.some((row) => row.policyDecision?.outcome === "blocked")) continue;
      const wormEntryId = savedAuditId(
        yield* Effect.promise(() =>
          audit(
            input.orgId,
            "agent-chat",
            "agent_chat.turn_failed",
            session.reason ?? "",
            "danger",
            env
          )
        )
      );
      const next = appendAgentChatActivity(session, "status", "Turn blocked", session.reason, {
        policyDecision: { outcome: "blocked", ruleId: AGENT_CHAT_RULE.turnBlocked },
        wormEntryId,
      });
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, next),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
    const latest = yield* listAgentChatSessionsEffect({
      orgId: input.orgId,
      env,
      includeArchived: true,
    });
    for (const session of latest) {
      let changed = false;
      const activity: AgentChatSession["activity"][number][] = [];
      for (const row of session.activity) {
        if (
          (row.title === "Managed dev server start" ||
            row.title === "Managed dev server started") &&
          !row.policyDecision
        ) {
          activity.push({
            ...row,
            policyDecision: { outcome: "allowed" as const, ruleId: AGENT_CHAT_RULE.devServerStart },
          });
          changed = true;
          continue;
        }
        if (row.title === "Turn checkpoint" && row.checkpointRef && !row.wormEntryId) {
          const wormEntryId = savedAuditId(
            yield* Effect.promise(() =>
              audit(
                input.orgId,
                "agent-chat",
                "agent_chat.checkpoint",
                `${row.checkpointRef} session=${session.id}`,
                "ok",
                env
              )
            )
          );
          activity.push({ ...row, wormEntryId });
          changed = true;
          continue;
        }
        activity.push(row);
      }
      if (!changed) continue;
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, env, { ...session, activity }),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }
  });

/**
 * After this console process starts, say whether the agent process is still
 * on the runner. Replies in the journal are not that process.
 */
export const noteAgentChatConsoleRestartEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (input.session.createdAt >= CONSOLE_STARTED_AT) return input.session;
    if (
      input.session.activity.some(
        (row) => row.title === "Console restart" && row.at >= CONSOLE_STARTED_AT
      )
    ) {
      return input.session;
    }
    let survived = false;
    if (input.session.runnerKind === "remote") {
      const host = yield* resolveAgentChatRunnerHostEffect({ env });
      if (host.runnerKind === "remote" && host.runnerBaseUrl) {
        const envelopes = yield* attachConsoleRunnerSessionEffect({
          baseUrl: host.runnerBaseUrl,
          sessionId: input.session.id,
          orgId: input.orgId,
          env,
        }).pipe(Effect.orElseSucceed(() => [] as SessionEnvelope[]));
        survived = envelopes.some(
          (envelope) =>
            !(envelope.event.type === "session.error" && envelope.event.code === "unknown_session")
        );
      }
    }
    const detail =
      input.session.runnerKind === "remote"
        ? survived
          ? "Decisions on this thread stay in the journal. The runner still has the agent process."
          : "Decisions on this thread stay in the journal. The runner has no live agent process for this thread."
        : "Decisions on this thread stay in the journal. A local coding-agent process does not survive a console restart.";
    const wormEntryId = savedAuditId(
      yield* Effect.promise(() =>
        audit(input.orgId, "agent-chat", "agent_chat.console_restart", detail, "warn", env)
      )
    );
    const next = appendAgentChatActivity(input.session, "status", "Console restart", detail, {
      wormEntryId,
    });
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, next),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Track D4 — when the browser reopens a remote-runner thread, reattach so the
 * turn keeps running on the runner. Local fallback cannot survive a console
 * process restart (never-build: no second runner); attach is a no-op there.
 */
export const reattachAgentChatSessionEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly lastSeq?: number | null;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    let session = input.session;
    if (session.runnerKind !== "remote") return session;
    if (session.status !== "working" && session.status !== "waiting_approval") {
      return session;
    }
    const host = yield* resolveAgentChatRunnerHostEffect({ env });
    if (host.runnerKind !== "remote" || !host.runnerBaseUrl) {
      return session;
    }
    const envelopes = yield* attachConsoleRunnerSessionEffect({
      baseUrl: host.runnerBaseUrl,
      sessionId: session.id,
      orgId: input.orgId?.trim() || "",
      lastSeq: input.lastSeq ?? null,
      env,
    });
    // Detach returns while the runner session is still being started. An attach
    // in that window sees unknown_session even though this console still owns
    // the turn. Do not journal that race as a finished failure.
    const runnerMissing =
      envelopes.length > 0 &&
      envelopes.every(
        (envelope) =>
          envelope.event.type === "session.error" && envelope.event.code === "unknown_session"
      );
    if (runnerMissing && hasLiveTurn(session.id)) {
      return input.session;
    }
    const liveStatus = session.status;
    const liveReason = session.reason;
    for (const envelope of envelopes) {
      session = applyRunnerEnvelopeToSession(session, envelope);
    }
    // Start replies with idle before the prompt finishes. Replaying that idle
    // must not mark a turn this console still owns as finished.
    if (
      hasLiveTurn(session.id) &&
      session.status === "idle" &&
      (liveStatus === "working" || liveStatus === "waiting_approval")
    ) {
      session = { ...session, status: liveStatus, reason: liveReason };
    }
    session = withRunnerHost(session, host);
    return yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, env, session),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

export const stopAgentChatTurnEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const existing = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    });
    if (existing?.runnerId && isHostedExecutionBlocked(env)) {
      yield* enqueueHostedRunnerControlEffect({
        orgId: input.orgId,
        session: existing,
        env,
        event: { type: "session.cancel" },
      });
    } else if (existing?.runnerKind === "remote") {
      yield* postRemoteRunnerControlEffect({
        sessionId: input.sessionId,
        orgId: input.orgId,
        event: { type: "session.cancel" },
        env,
      });
    }
    const stopped = yield* Effect.promise(() => requestLiveStop(input.sessionId));
    const stopAt = new Date().toISOString();
    yield* setCloudTurnStopRequestedEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env,
      at: stopAt,
    }).pipe(
      Effect.mapError(
        (error) => new Error(`Could not record stop for this turn. Try again. ${error.message}`)
      )
    );
    const saved = yield* Effect.tryPromise({
      try: () =>
        Effect.runPromise(
          mutateAgentChatJournalEffect({
            orgId: input.orgId,
            env,
            mutate: (sessions) => {
              const current = sessions.find((row) => row.id === input.sessionId);
              if (!current) return { sessions, result: null };
              if (
                !stopped &&
                current.status !== "working" &&
                current.status !== "waiting_approval"
              ) {
                return { sessions, result: current };
              }
              if (current.status !== "working" && current.status !== "waiting_approval") {
                return { sessions, result: current };
              }
              const alreadyNoted = current.messages.some(
                (message) => message.role === "system" && message.text === "Stop requested."
              );
              const noted = alreadyNoted
                ? current
                : appendAgentChatMessage(current, "system", "Stop requested.");
              const next = {
                ...noted,
                status:
                  current.status === "waiting_approval"
                    ? ("waiting_approval" as const)
                    : current.status,
                turnStopRequestedAt: stopAt,
                updatedAt: stopAt,
              };
              return {
                sessions: replaceAgentChatSession(sessions, next),
                result: next,
              };
            },
          })
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    if (!saved) return yield* Effect.fail(new Error("Session not found"));
    // Act first: the stop is already applied. Do not wait on the audit log.
    void auditOrKeep({
      orgId: input.orgId,
      actor: input.actor,
      action: "agent_chat.turn_stopped",
      outcome: `${input.sessionId}:by=${input.actor}`,
      tone: "warn",
      env,
    });
    return saved;
  });
