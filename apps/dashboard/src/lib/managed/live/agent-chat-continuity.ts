/**
 * ACH-08 — after this console process starts, list/open must journal whether
 * a previously working turn's agent process survived. Decision durability is
 * not process survival. local_fallback ACP children die with the console.
 */
import { Effect } from "effect";

import {
  attachConsoleRunnerSessionEffect,
  resolveAgentChatRunnerHostEffect,
} from "@/lib/managed/live/agent-chat-runner-host";
import type {
  AgentChatRunnerKind,
  AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { isCloudModelProviderId } from "@/lib/managed/live/agent-chat-cloud-model";
import {
  cloudTurnHeartbeatFresh,
  readCloudTurnSignalEffect,
} from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import { hasLiveTurn } from "@/lib/managed/live/agent-chat-runtime";

export const CONTINUITY_REMOTE_SURVIVED =
  "Console restarted while this turn was running. The runner still has the agent process.";

export const CONTINUITY_REMOTE_LOST =
  "Console restarted while this turn was running. The runner does not have the agent process.";

export const CONTINUITY_LOCAL_FALLBACK_LOST =
  "Console restarted while this turn was running. Local ACP did not survive; resume or start again. A remote runner keeps the turn alive across console restarts.";

export const CONTINUITY_LOCAL_MODEL_LOST =
  "Console restarted while this local-model turn was completing. The local turn did not survive the restart.";

export const CONTINUITY_CLOUD_MODEL_LOST =
  "Console restarted while this cloud-model turn was running. The turn did not survive the restart.";

export type ContinuityVerdict = {
  readonly needed: boolean;
  readonly processSurvived: boolean;
  readonly keepWorking: boolean;
  readonly reason: string | null;
};

export function isLocalModelTurn(session: { readonly providerId?: string | null }): boolean {
  return session.providerId === "local";
}

export function isCloudModelTurn(session: { readonly providerId?: string | null }): boolean {
  return isCloudModelProviderId(session.providerId);
}

export function continuityJournalAlreadyRecorded(
  session: Pick<AgentChatSession, "messages">,
  reason: string
): boolean {
  return session.messages.some((message) => message.text === reason);
}

export function attachShowsLiveAgentProcess(
  envelopes: readonly { readonly event: { readonly type: string; readonly code?: string } }[]
): boolean {
  if (envelopes.length === 0) return false;
  return !envelopes.some(
    (envelope) =>
      envelope.event.type === "session.error" &&
      (envelope.event.code === "unknown_session" || envelope.event.code === "org_mismatch")
  );
}

/**
 * Classify a working turn whose in-process live map entry is gone.
 * Remote survival is only claimed when the caller already probed attach.
 */
export function classifyWorkingTurnContinuity(input: {
  readonly status: string;
  readonly liveTurnPresent: boolean;
  readonly runnerKind: AgentChatRunnerKind | null;
  readonly providerId: string | null;
  readonly remoteProcessSurvived: boolean | null;
}): ContinuityVerdict {
  if (input.status !== "working") {
    return { needed: false, processSurvived: false, keepWorking: false, reason: null };
  }
  if (input.liveTurnPresent) {
    return { needed: false, processSurvived: true, keepWorking: true, reason: null };
  }
  if (isLocalModelTurn(input)) {
    return {
      needed: true,
      processSurvived: false,
      keepWorking: false,
      reason: CONTINUITY_LOCAL_MODEL_LOST,
    };
  }
  if (isCloudModelProviderId(input.providerId)) {
    return {
      needed: true,
      processSurvived: false,
      keepWorking: false,
      reason: CONTINUITY_CLOUD_MODEL_LOST,
    };
  }
  if (input.runnerKind === "remote") {
    if (input.remoteProcessSurvived === true) {
      return {
        needed: true,
        processSurvived: true,
        keepWorking: true,
        reason: CONTINUITY_REMOTE_SURVIVED,
      };
    }
    return {
      needed: true,
      processSurvived: false,
      keepWorking: false,
      reason: CONTINUITY_REMOTE_LOST,
    };
  }
  return {
    needed: true,
    processSurvived: false,
    keepWorking: false,
    reason: CONTINUITY_LOCAL_FALLBACK_LOST,
  };
}

export const probeRemoteAgentProcessEffect = (input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<
  {
    readonly survived: boolean;
    readonly envelopes: readonly import("clawql-agents").SessionEnvelope[];
  },
  never
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const host = yield* resolveAgentChatRunnerHostEffect({
      env,
      fetchImpl: input.fetchImpl,
    });
    if (host.runnerKind !== "remote" || !host.runnerBaseUrl) {
      return { survived: false, envelopes: [] };
    }
    const attached = yield* attachConsoleRunnerSessionEffect({
      baseUrl: host.runnerBaseUrl,
      sessionId: input.sessionId,
      orgId: input.orgId,
      lastSeq: null,
      env: {
        ...env,
        CLAWQL_AGENT_CHAT_RUNNER_TIMEOUT_MS:
          env.CLAWQL_AGENT_CHAT_CONTINUITY_ATTACH_MS?.trim() || "2500",
      },
      fetchImpl: input.fetchImpl,
    }).pipe(Effect.catch(() => Effect.succeed([] as const)));
    return {
      survived: attachShowsLiveAgentProcess(attached),
      envelopes: attached,
    };
  });

export const evaluateSessionContinuityEffect = (input: {
  readonly session: AgentChatSession;
  readonly orgId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<
  ContinuityVerdict & {
    readonly envelopes: readonly import("clawql-agents").SessionEnvelope[];
  },
  never
> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const cloudSignal = isCloudModelTurn(input.session)
      ? yield* readCloudTurnSignalEffect({
          orgId: input.orgId,
          sessionId: input.session.id,
          env,
        })
      : null;
    const liveTurnPresent =
      hasLiveTurn(input.session.id) || cloudTurnHeartbeatFresh(cloudSignal);
    if (input.session.runnerId?.trim()) {
      return {
        needed: false,
        processSurvived: false,
        keepWorking: input.session.status === "working",
        reason: null,
        envelopes: [],
      };
    }
    if (input.session.status !== "working" || liveTurnPresent) {
      return {
        ...classifyWorkingTurnContinuity({
          status: input.session.status,
          liveTurnPresent,
          runnerKind: input.session.runnerKind,
          providerId: input.session.providerId,
          remoteProcessSurvived: null,
        }),
        envelopes: [],
      };
    }
    if (
      input.session.runnerKind === "remote" &&
      !isLocalModelTurn(input.session) &&
      !isCloudModelTurn(input.session)
    ) {
      const probe = yield* probeRemoteAgentProcessEffect({
        sessionId: input.session.id,
        orgId: input.orgId,
        env: input.env,
        fetchImpl: input.fetchImpl,
      });
      return {
        ...classifyWorkingTurnContinuity({
          status: input.session.status,
          liveTurnPresent: false,
          runnerKind: "remote",
          providerId: input.session.providerId,
          remoteProcessSurvived: probe.survived,
        }),
        envelopes: probe.envelopes,
      };
    }
    return {
      ...classifyWorkingTurnContinuity({
        status: input.session.status,
        liveTurnPresent: false,
        runnerKind: input.session.runnerKind,
        providerId: input.session.providerId,
        remoteProcessSurvived: null,
      }),
      envelopes: [],
    };
  });
