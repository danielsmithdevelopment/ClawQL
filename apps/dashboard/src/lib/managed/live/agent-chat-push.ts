/**
 * Track E2 — push when an Agent Chat turn parks for approval, and when a
 * turn finishes so a person who walked away can pick it up.
 * Uses registered Expo push tokens; never fails the turn if push fails.
 */
import type { DocumentDataPolicy } from "clawql-core/data-policy";
import { Effect } from "effect";

import { resolvePublicAppOrigin } from "@/lib/managed/console-origin";
import { agentChatSessionUsesPrivateNotesEffect } from "@/lib/managed/live/agent-chat-session-lifecycle";
import { getAgentChatSessionEffect } from "@/lib/managed/live/agent-session-journal";
import { loadManagedDocumentDataPolicyEffect } from "@/lib/managed/live/data-policy";
import { redactTextForExternalShare } from "@/lib/managed/live/document-external-share";
import { listManagedPushDevicesEffect } from "@/lib/managed/live/devices-push";

export type AgentChatParkPushPayload = {
  readonly type: "agent_chat_approval";
  readonly sessionId: string;
  readonly permissionId: string;
  readonly url: string;
};

export type AgentChatTurnCompletePushPayload = {
  readonly type: "agent_chat_turn_complete";
  readonly sessionId: string;
  readonly url: string;
};

export type AgentChatParkPushMessage = {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  readonly data: AgentChatParkPushPayload;
  readonly sound: "default";
};

export type AgentChatTurnCompletePushMessage = {
  readonly to: string;
  readonly title: string;
  readonly body: string;
  readonly data: AgentChatTurnCompletePushPayload;
  readonly sound: "default";
};

export function agentChatParkDeepLink(input: {
  readonly apiBase: string;
  readonly sessionId: string;
}): string {
  const base = input.apiBase.replace(/\/$/, "");
  return `${base}/app/agent-chat/${encodeURIComponent(input.sessionId)}`;
}

export function agentChatTurnCompleteDeepLink(input: {
  readonly apiBase: string;
  readonly sessionId: string;
}): string {
  return agentChatParkDeepLink(input);
}

export function buildAgentChatParkPushMessages(input: {
  readonly tokens: readonly string[];
  readonly sessionId: string;
  readonly permissionId: string;
  readonly prompt: string;
  readonly apiBase: string;
  readonly policy?: DocumentDataPolicy;
  readonly threadLocalOnly?: boolean;
}): readonly AgentChatParkPushMessage[] {
  const url = agentChatParkDeepLink({
    apiBase: input.apiBase,
    sessionId: input.sessionId,
  });
  const safePrompt = redactTextForExternalShare(
    input.prompt,
    input.policy,
    input.threadLocalOnly === true
  );
  const body = safePrompt.trim().slice(0, 140) || "A coding-agent turn is waiting on you.";
  return input.tokens
    .map((token) => token.trim())
    .filter(Boolean)
    .map((to) => ({
      to,
      title: "Agent Chat needs you",
      body,
      sound: "default" as const,
      data: {
        type: "agent_chat_approval" as const,
        sessionId: input.sessionId,
        permissionId: input.permissionId,
        url,
      },
    }));
}

export function buildAgentChatTurnCompletePushMessages(input: {
  readonly tokens: readonly string[];
  readonly sessionId: string;
  readonly apiBase: string;
}): readonly AgentChatTurnCompletePushMessage[] {
  const url = agentChatTurnCompleteDeepLink({
    apiBase: input.apiBase,
    sessionId: input.sessionId,
  });
  return input.tokens
    .map((token) => token.trim())
    .filter(Boolean)
    .map((to) => ({
      to,
      title: "Agent Chat turn finished",
      body: "Open the thread to pick up the result.",
      sound: "default" as const,
      data: {
        type: "agent_chat_turn_complete" as const,
        sessionId: input.sessionId,
        url,
      },
    }));
}

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

function pushApiBase(env: NodeJS.ProcessEnv): string {
  return resolvePublicAppOrigin(env);
}

const sendExpoPushMessagesEffect = (input: {
  readonly messages: readonly { readonly to: string }[];
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const fetchImpl = input.fetchImpl ?? fetch;
    yield* Effect.tryPromise({
      try: async () => {
        const res = await fetchImpl(EXPO_PUSH_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(input.env.EXPO_ACCESS_TOKEN?.trim()
              ? { Authorization: `Bearer ${input.env.EXPO_ACCESS_TOKEN.trim()}` }
              : {}),
          },
          body: JSON.stringify(input.messages),
        });
        if (!res.ok) {
          throw new Error(`Expo push HTTP ${res.status}`);
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.catch(() => Effect.void));
  });

export const notifyAgentChatParkedEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly permissionId: string;
  readonly prompt: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<{ readonly attempted: number; readonly skipped: string | null }, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (truthy(env.CLAWQL_PUSH_DISABLED) || truthy(env.CLAWQL_AGENT_CHAT_PUSH_DISABLED)) {
      return { attempted: 0, skipped: "disabled" as const };
    }
    const listed = yield* listManagedPushDevicesEffect({
      orgId: input.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed({ devices: [], source: "fixture" as const })));
    const tokens = listed.devices.map((d) => d.token).filter(Boolean);
    if (tokens.length === 0) {
      return { attempted: 0, skipped: "no_devices" as const };
    }
    const policy = yield* loadManagedDocumentDataPolicyEffect({
      orgId: input.orgId,
      env,
    });
    const session = yield* getAgentChatSessionEffect({
      id: input.sessionId,
      orgId: input.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed(null)));
    const usesPrivateNotes = session
      ? yield* agentChatSessionUsesPrivateNotesEffect({
          session,
          orgId: input.orgId,
          env,
        })
      : false;
    const messages = buildAgentChatParkPushMessages({
      tokens,
      sessionId: input.sessionId,
      permissionId: input.permissionId,
      prompt: usesPrivateNotes ? "" : input.prompt,
      apiBase: pushApiBase(env),
      policy,
      threadLocalOnly: session?.localOnly === true || usesPrivateNotes,
    });
    if (messages.length === 0) {
      return { attempted: 0, skipped: "no_messages" as const };
    }
    yield* sendExpoPushMessagesEffect({
      messages,
      env,
      fetchImpl: input.fetchImpl,
    });
    return { attempted: messages.length, skipped: null };
  }).pipe(Effect.catch(() => Effect.succeed({ attempted: 0, skipped: "error" as const })));

export const notifyAgentChatTurnCompleteEffect = (input: {
  readonly orgId: string;
  readonly sessionId: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
}): Effect.Effect<{ readonly attempted: number; readonly skipped: string | null }, never> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    if (truthy(env.CLAWQL_PUSH_DISABLED) || truthy(env.CLAWQL_AGENT_CHAT_PUSH_DISABLED)) {
      return { attempted: 0, skipped: "disabled" as const };
    }
    const listed = yield* listManagedPushDevicesEffect({
      orgId: input.orgId,
      env,
    }).pipe(Effect.catch(() => Effect.succeed({ devices: [], source: "fixture" as const })));
    const tokens = listed.devices.map((d) => d.token).filter(Boolean);
    if (tokens.length === 0) {
      return { attempted: 0, skipped: "no_devices" as const };
    }
    const messages = buildAgentChatTurnCompletePushMessages({
      tokens,
      sessionId: input.sessionId,
      apiBase: pushApiBase(env),
    });
    if (messages.length === 0) {
      return { attempted: 0, skipped: "no_messages" as const };
    }
    yield* sendExpoPushMessagesEffect({
      messages,
      env,
      fetchImpl: input.fetchImpl,
    });
    return { attempted: messages.length, skipped: null };
  }).pipe(Effect.catch(() => Effect.succeed({ attempted: 0, skipped: "error" as const })));

function truthy(raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}
