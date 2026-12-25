/**
 * Cloud-model Agent Chat turns.
 * Each org uses its own vault key. The key is passed into the adapter config
 * and is never written to process.env, the journal, logs, or error text.
 */
import { readJsonObjectFile, writeJsonObjectFileAtomic } from "clawql-core";
import {
  createAnthropicAdapter,
  createOpenAiAdapter,
  createOpenAiCompatibleAdapter,
  inferenceSecretPolicyBlock,
} from "clawql-inference/plugin";
import { Effect } from "effect";

import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import type { AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import {
  resolveAgentChatModelSecretsEffect,
  type AgentChatModelEnvKey,
} from "@/lib/managed/live/agent-chat-model-secrets";
import {
  attachLiveCancel,
  endLiveTurn,
  liveTurnStopped,
} from "@/lib/managed/live/agent-chat-runtime";
import {
  clearAgentChatPartialEffect,
  noteAgentChatDeltaEffect,
  readAgentChatPartialEffect,
} from "@/lib/managed/live/runner-channel-partials";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

import {
  audit,
  recordAgentChatUsageOrNote,
  savedAuditId,
  saveSession,
} from "./agent-chat-turn/save";

export const ADD_YOUR_API_KEY_MESSAGE = "Add your API key";
export const OLDER_MESSAGES_LEFT_OUT = "Older messages were left out";
export const CLOUD_MODEL_LIST_FAILED = "Could not load the model list. Type a model name.";

export const CLOUD_MODEL_PROVIDER_IDS = ["anthropic", "openai", "google", "xai"] as const;
export type CloudModelProviderId = (typeof CLOUD_MODEL_PROVIDER_IDS)[number];

type CloudModelSpec = {
  readonly id: CloudModelProviderId;
  readonly label: string;
  readonly envKey: AgentChatModelEnvKey;
  readonly defaultBaseUrl: string;
  readonly baseUrlEnv: string;
  readonly adapter: "anthropic" | "openai" | "openai-compatible";
};

const CLOUD_MODEL_SPECS: readonly CloudModelSpec[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    envKey: "ANTHROPIC_API_KEY",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    baseUrlEnv: "CLAWQL_ANTHROPIC_BASE_URL",
    adapter: "anthropic",
  },
  {
    id: "openai",
    label: "OpenAI",
    envKey: "OPENAI_API_KEY",
    defaultBaseUrl: "https://api.openai.com/v1",
    baseUrlEnv: "CLAWQL_OPENAI_BASE_URL",
    adapter: "openai",
  },
  {
    id: "google",
    label: "Google",
    envKey: "GOOGLE_API_KEY",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    baseUrlEnv: "CLAWQL_GOOGLE_OPENAI_BASE_URL",
    adapter: "openai-compatible",
  },
  {
    id: "xai",
    label: "xAI",
    envKey: "XAI_API_KEY",
    defaultBaseUrl: "https://api.x.ai/v1",
    baseUrlEnv: "CLAWQL_XAI_BASE_URL",
    adapter: "openai-compatible",
  },
];

const MODEL_LIST_TTL_MS = 60 * 60 * 1000;
const CONVERSATION_MESSAGE_LIMIT = 24;
const CONVERSATION_CHAR_LIMIT = 24_000;
const DEFAULT_TURN_MS = 90_000;

type ModelListCache = {
  version: 1;
  providers: Record<string, { models: string[]; fetchedAt: string }>;
};

export function isCloudModelProviderId(
  value: string | null | undefined
): value is CloudModelProviderId {
  return CLOUD_MODEL_PROVIDER_IDS.includes(value as CloudModelProviderId);
}

function specFor(providerId: string): CloudModelSpec | null {
  return CLOUD_MODEL_SPECS.find((row) => row.id === providerId) ?? null;
}

function cloudModelBaseUrl(spec: CloudModelSpec, env: NodeJS.ProcessEnv): string {
  const override = env[spec.baseUrlEnv]?.trim();
  return (override || spec.defaultBaseUrl).replace(/\/$/, "");
}

function turnTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.CLAWQL_AGENT_CHAT_CLOUD_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TURN_MS;
}

/** Org vault only. Host / server keys are never used for cloud-model turns. */
export const resolveOrgCloudModelKeyEffect = (input: {
  readonly orgId: string;
  readonly providerId: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<{ readonly key: string; readonly envKey: AgentChatModelEnvKey } | null, never> =>
  Effect.gen(function* () {
    const spec = specFor(input.providerId);
    if (!spec) return null;
    const resolved = yield* resolveAgentChatModelSecretsEffect({
      orgId: input.orgId,
      env: input.env,
      providerId: spec.id,
      requireOrgVault: true,
    });
    const keys =
      spec.id === "anthropic"
        ? (["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"] as const)
        : spec.id === "google"
          ? (["GOOGLE_API_KEY", "GEMINI_API_KEY"] as const)
          : ([spec.envKey] as const);
    for (const envKey of keys) {
      const binding = resolved.bindings.find((row) => row.envKey === envKey);
      if (binding?.source === "org_vault" && binding.value?.trim()) {
        return { key: binding.value.trim(), envKey };
      }
    }
    return null;
  });

function redactSecrets(text: string, secrets: readonly string[]): string {
  let next = text;
  for (const secret of secrets) {
    const value = secret.trim();
    if (value.length >= 4) next = next.split(value).join("[redacted]");
  }
  return next
    .replace(/\b(?:sk|rk|pk|cqk)_[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]");
}

export function cloudModelErrorMessage(input: {
  readonly error: unknown;
  readonly secrets?: readonly string[];
  readonly timedOut?: boolean;
  readonly stopped?: boolean;
}): string {
  if (input.stopped) return "Stopped";
  if (input.timedOut) return "The model provider timed out. Try again.";
  const raw = input.error instanceof Error ? input.error.message : String(input.error ?? "");
  const text = redactSecrets(raw, input.secrets ?? []);
  const status = /HTTP\s+(\d{3})/.exec(text)?.[1];
  const retry = /retry-after\s+([0-9]+)/i.exec(text)?.[1];
  if (status === "401" || /invalid.?api.?key|incorrect api key|unauthorized/i.test(text)) {
    return "The API key was rejected. Check the key in Connections.";
  }
  if (
    status === "402" ||
    /insufficient.?quota|no credit|credit.?balance|billing|payment required/i.test(text)
  ) {
    return "This API key has no remaining credit with the model provider.";
  }
  if (status === "429" || /rate.?limit/i.test(text)) {
    return retry
      ? `The model provider rate-limited this request. Try again in ${retry} seconds.`
      : "The model provider rate-limited this request. Try again shortly.";
  }
  if (
    /too long|context.?length|maximum context|prompt is too long|max_tokens/i.test(text) ||
    status === "413"
  ) {
    return "This conversation is too long for the selected model.";
  }
  if (status && Number(status) >= 500) {
    return "The model provider is unavailable. Try again shortly.";
  }
  if (/abort|timeout|timed out|ETIMEDOUT/i.test(text)) {
    return "The model provider timed out. Try again.";
  }
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|network/i.test(text)) {
    return "The model provider is unavailable. Try again shortly.";
  }
  return text.trim() || "The model provider request failed.";
}

function parseOpenAiModels(body: unknown): string[] {
  if (!body || typeof body !== "object" || !("data" in body)) return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data
    .map((row) => {
      if (!row || typeof row !== "object") return "";
      const id = (row as { id?: unknown }).id;
      return typeof id === "string" ? id.trim() : "";
    })
    .filter(Boolean);
}

function parseAnthropicModels(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data
    .map((row) => {
      if (!row || typeof row !== "object") return "";
      const id = (row as { id?: unknown }).id;
      return typeof id === "string" ? id.trim() : "";
    })
    .filter(Boolean);
}

const cachePathEffect = (orgId: string, env: NodeJS.ProcessEnv): Effect.Effect<string, Error> =>
  resolveManagedStorePathEffect({
    orgId,
    env,
    segments: ["Dashboard", "agent-chat-cloud-models.json"],
  }).pipe(Effect.mapError((error) => new Error(error.detail ?? error.reason)));

const readModelCacheEffect = (
  orgId: string,
  env: NodeJS.ProcessEnv
): Effect.Effect<ModelListCache, never> =>
  cachePathEffect(orgId, env).pipe(
    Effect.flatMap((path) =>
      Effect.tryPromise({
        try: () => readJsonObjectFile(path),
        catch: () => null,
      })
    ),
    Effect.map((raw) => {
      if (!raw || raw.version !== 1 || !raw.providers || typeof raw.providers !== "object") {
        return { version: 1 as const, providers: {} };
      }
      return raw as ModelListCache;
    }),
    Effect.orElseSucceed(() => ({ version: 1 as const, providers: {} }))
  );

const writeModelCacheEffect = (input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly providerId: string;
  readonly models: readonly string[];
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const path = yield* cachePathEffect(input.orgId, input.env).pipe(
      Effect.orElseSucceed(() => "")
    );
    if (!path) return;
    const current = yield* readModelCacheEffect(input.orgId, input.env);
    const next: ModelListCache = {
      version: 1,
      providers: {
        ...current.providers,
        [input.providerId]: {
          models: [...input.models],
          fetchedAt: new Date().toISOString(),
        },
      },
    };
    yield* Effect.tryPromise({
      try: () => writeJsonObjectFileAtomic(path, next),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

const fetchProviderModelsEffect = (input: {
  readonly spec: CloudModelSpec;
  readonly apiKey: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<readonly string[], Error> =>
  Effect.tryPromise({
    try: async () => {
      const base = cloudModelBaseUrl(input.spec, input.env);
      const headers: Record<string, string> =
        input.spec.adapter === "anthropic"
          ? {
              "x-api-key": input.apiKey,
              "anthropic-version": "2023-06-01",
            }
          : { Authorization: `Bearer ${input.apiKey}` };
      const res = await fetch(`${base}/models`, { method: "GET", headers });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const body = (await res.json()) as unknown;
      const models =
        input.spec.adapter === "anthropic" ? parseAnthropicModels(body) : parseOpenAiModels(body);
      if (models.length === 0) throw new Error("empty model list");
      return models;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

export const listCloudModelProvidersEffect = (
  env: NodeJS.ProcessEnv,
  orgId?: string | null
): Effect.Effect<readonly AgentChatProvider[], Error> =>
  Effect.gen(function* () {
    const rows: AgentChatProvider[] = [];
    const secrets = orgId?.trim()
      ? yield* resolveAgentChatModelSecretsEffect({
          orgId,
          env,
          requireOrgVault: true,
        })
      : null;
    const cache = orgId?.trim() ? yield* readModelCacheEffect(orgId, env) : null;
    for (const spec of CLOUD_MODEL_SPECS) {
      if (!orgId?.trim() || !secrets) {
        rows.push({
          id: spec.id,
          label: spec.label,
          kind: "cloud-model",
          available: false,
          models: [],
          reason: ADD_YOUR_API_KEY_MESSAGE,
          credentialSource: "none",
        });
        continue;
      }
      const keys =
        spec.id === "anthropic"
          ? (["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"] as const)
          : spec.id === "google"
            ? (["GOOGLE_API_KEY", "GEMINI_API_KEY"] as const)
            : ([spec.envKey] as const);
      const binding = keys
        .map((envKey) => secrets.bindings.find((row) => row.envKey === envKey))
        .find((row) => row?.source === "org_vault" && row.value?.trim());
      const orgKey = binding?.value?.trim()
        ? { key: binding.value.trim(), envKey: binding.envKey }
        : null;
      if (!orgKey) {
        rows.push({
          id: spec.id,
          label: spec.label,
          kind: "cloud-model",
          available: false,
          models: [],
          reason: ADD_YOUR_API_KEY_MESSAGE,
          credentialSource: "none",
        });
        continue;
      }
      const cached = cache?.providers[spec.id];
      const fresh =
        cached &&
        Array.isArray(cached.models) &&
        cached.models.length > 0 &&
        Date.now() - Date.parse(cached.fetchedAt) < MODEL_LIST_TTL_MS;
      if (fresh && cached) {
        rows.push({
          id: spec.id,
          label: spec.label,
          kind: "cloud-model",
          available: true,
          models: cached.models,
          reason: null,
          credentialSource: "org_vault",
        });
        continue;
      }
      const listed = yield* fetchProviderModelsEffect({
        spec,
        apiKey: orgKey.key,
        env,
      }).pipe(Effect.result);
      if (listed._tag === "Success") {
        yield* writeModelCacheEffect({
          orgId,
          env,
          providerId: spec.id,
          models: listed.success,
        });
        rows.push({
          id: spec.id,
          label: spec.label,
          kind: "cloud-model",
          available: true,
          models: listed.success,
          reason: null,
          credentialSource: "org_vault",
        });
      } else {
        rows.push({
          id: spec.id,
          label: spec.label,
          kind: "cloud-model",
          available: true,
          models: [],
          reason: CLOUD_MODEL_LIST_FAILED,
          credentialSource: "org_vault",
        });
      }
    }
    return rows;
  });

export function historyForCloudModel(session: AgentChatSession): {
  readonly messages: { role: "user" | "assistant"; content: string }[];
  readonly dropped: boolean;
} {
  const turns = session.messages
    .filter((message) => message.role === "operator" || message.role === "agent")
    .map((message) => ({
      role: message.role === "operator" ? ("user" as const) : ("assistant" as const),
      content: message.text,
    }));
  let kept = turns;
  let dropped = false;
  while (kept.length > CONVERSATION_MESSAGE_LIMIT) {
    kept = kept.slice(1);
    dropped = true;
  }
  while (kept.reduce((sum, row) => sum + row.content.length, 0) > CONVERSATION_CHAR_LIMIT) {
    if (kept.length <= 1) break;
    kept = kept.slice(1);
    dropped = true;
  }
  return { messages: kept, dropped };
}

function createAdapter(spec: CloudModelSpec, apiKey: string, env: NodeJS.ProcessEnv) {
  const config = { apiKey, baseUrl: cloudModelBaseUrl(spec, env) };
  if (spec.adapter === "anthropic") return createAnthropicAdapter(config);
  if (spec.adapter === "openai") return createOpenAiAdapter(config);
  return createOpenAiCompatibleAdapter({
    ...config,
    provider: spec.id,
    apiKeyEnvName: spec.envKey,
  });
}

function abortSignals(timeoutMs: number): {
  readonly controller: AbortController;
  readonly timedOut: () => boolean;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  return {
    controller,
    timedOut: () => timedOut,
    dispose: () => clearTimeout(timer),
  };
}

export const completeCloudModelAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
}): Effect.Effect<AgentChatSession, Error> =>
  Effect.gen(function* () {
    const spec = specFor(input.provider.id);
    let session = input.session;
    if (!spec) {
      endLiveTurn(session.id);
      return yield* Effect.fail(new Error("Unknown cloud model provider"));
    }
    const orgKey = yield* resolveOrgCloudModelKeyEffect({
      orgId: input.orgId,
      providerId: spec.id,
      env: input.env,
    });
    if (!orgKey) {
      endLiveTurn(session.id);
      const reason = ADD_YOUR_API_KEY_MESSAGE;
      const blocked = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(session, "system", reason),
          "status",
          "Cloud model unavailable",
          reason,
          {
            policyDecision: {
              outcome: "blocked",
              ruleId: AGENT_CHAT_RULE.unavailable,
            },
          }
        ),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        updatedAt: new Date().toISOString(),
      };
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    const history = historyForCloudModel(session);
    if (history.dropped) {
      const already = session.messages.some((message) => message.text === OLDER_MESSAGES_LEFT_OUT);
      if (!already) {
        session = appendAgentChatMessage(session, "system", OLDER_MESSAGES_LEFT_OUT);
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, session),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }
    }

    const chatMessages = history.messages.map((row) => ({
      role: row.role,
      content: row.content,
    }));
    const secretBlock = inferenceSecretPolicyBlock(chatMessages);
    if (secretBlock) {
      endLiveTurn(session.id);
      const blocked = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(session, "system", secretBlock),
          "status",
          "Cloud model blocked",
          secretBlock,
          {
            policyDecision: {
              outcome: "blocked",
              ruleId: AGENT_CHAT_RULE.turnBlocked,
            },
          }
        ),
        status: "blocked" as const,
        reason: secretBlock,
        pendingPermission: null,
        keySource: "org" as const,
        updatedAt: new Date().toISOString(),
      };
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    session = { ...session, keySource: "org" };
    const adapter = createAdapter(spec, orgKey.key, input.env);
    const timeout = abortSignals(turnTimeoutMs(input.env));
    attachLiveCancel(session.id, async () => {
      timeout.controller.abort();
    });
    if (liveTurnStopped(session.id)) timeout.controller.abort();

    const messageId = `cloud_${session.id}`;
    let seq = 0;
    let partial = "";
    let promptTokens = 0;
    let completionTokens = 0;

    const streamed = yield* Effect.tryPromise({
      try: async () => {
        if (adapter.streamComplete) {
          for await (const delta of adapter.streamComplete(input.modelId, chatMessages, {
            signal: timeout.controller.signal,
            onUsage: (usage) => {
              promptTokens = usage.inputTokens;
              completionTokens = usage.outputTokens;
            },
          })) {
            if (liveTurnStopped(session.id) || timeout.controller.signal.aborted) break;
            partial += delta;
            seq += 1;
            await Effect.runPromise(
              noteAgentChatDeltaEffect({
                orgId: input.orgId,
                sessionId: session.id,
                messageId,
                textDelta: delta,
                seq,
                env: input.env,
              })
            );
          }
          return;
        }
        const completed = await adapter.complete(input.modelId, chatMessages, {
          signal: timeout.controller.signal,
        });
        partial = completed.content;
        promptTokens = completed.usage?.inputTokens ?? 0;
        completionTokens = completed.usage?.outputTokens ?? 0;
        seq += 1;
        await Effect.runPromise(
          noteAgentChatDeltaEffect({
            orgId: input.orgId,
            sessionId: session.id,
            messageId,
            textDelta: partial,
            seq,
            env: input.env,
          })
        );
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(Effect.result);

    if (streamed._tag === "Failure") {
      const error = streamed.failure;
      timeout.dispose();
      const stopped = liveTurnStopped(session.id);
      if (!stopped) {
        yield* clearAgentChatPartialEffect({
          orgId: input.orgId,
          sessionId: session.id,
          env: input.env,
        }).pipe(Effect.orElseSucceed(() => undefined));
        endLiveTurn(session.id);
        const reason = cloudModelErrorMessage({
          error,
          secrets: [orgKey.key],
          timedOut: timeout.timedOut(),
        });
        const current =
          (yield* getAgentChatSessionEffect({
            id: session.id,
            orgId: input.orgId,
            env: input.env,
          })) ?? session;
        const wormEntryId = savedAuditId(
          yield* Effect.promise(() =>
            audit(
              input.orgId,
              input.actor,
              "agent_chat.cloud_turn_failed",
              reason,
              "danger",
              input.env
            )
          )
        );
        const blocked = {
          ...appendAgentChatActivity(
            appendAgentChatMessage(current, "system", reason),
            "status",
            "Cloud turn failed",
            reason,
            {
              policyDecision: {
                outcome: "blocked",
                ruleId: AGENT_CHAT_RULE.turnBlocked,
              },
              wormEntryId,
            }
          ),
          status: "blocked" as const,
          reason,
          pendingPermission: null,
          keySource: "org" as const,
          updatedAt: new Date().toISOString(),
        };
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, blocked),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        return yield* Effect.fail(new Error(reason));
      }
    }

    timeout.dispose();
    const storedPartial = yield* readAgentChatPartialEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => null));
    const reply = (partial || storedPartial?.text || "").trim();
    const stopped = liveTurnStopped(session.id) || timeout.controller.signal.aborted;
    yield* clearAgentChatPartialEffect({
      orgId: input.orgId,
      sessionId: session.id,
      seq,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined));

    const current =
      (yield* getAgentChatSessionEffect({
        id: session.id,
        orgId: input.orgId,
        env: input.env,
      })) ?? session;

    if (stopped && !timeout.timedOut()) {
      const stoppedSession = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(
            reply ? appendAgentChatMessage(current, "agent", reply) : current,
            "system",
            "Stopped"
          ),
          "status",
          "Stopped",
          reply || "Stopped"
        ),
        status: "idle" as const,
        reason: null,
        pendingPermission: null,
        keySource: "org" as const,
        updatedAt: new Date().toISOString(),
      };
      endLiveTurn(session.id);
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, stoppedSession),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if (timeout.timedOut() && !reply) {
      endLiveTurn(session.id);
      const reason = cloudModelErrorMessage({ error: new Error("timeout"), timedOut: true });
      const blocked = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(current, "system", reason),
          "status",
          "Cloud turn failed",
          reason
        ),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        keySource: "org" as const,
        updatedAt: new Date().toISOString(),
      };
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return yield* Effect.fail(new Error(reason));
    }

    if (!reply) {
      endLiveTurn(session.id);
      const reason = "The model provider returned an empty reply.";
      const blocked = {
        ...appendAgentChatMessage(current, "system", reason),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        updatedAt: new Date().toISOString(),
      };
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return yield* Effect.fail(new Error(reason));
    }

    const wormEntryId = savedAuditId(
      yield* Effect.promise(() =>
        audit(
          input.orgId,
          input.actor,
          "agent_chat.cloud_turn",
          `${input.provider.label} · ${input.modelId}`,
          "ok",
          input.env
        )
      )
    );
    const finished = {
      ...appendAgentChatActivity(
        appendAgentChatMessage(current, "agent", reply),
        "status",
        "Cloud turn completed",
        `${input.provider.label} · ${input.modelId}`,
        {
          policyDecision: {
            outcome: "allowed",
            ruleId: AGENT_CHAT_RULE.cloudTurn,
          },
          wormEntryId,
        }
      ),
      status: "idle" as const,
      reason: null,
      pendingPermission: null,
      keySource: "org" as const,
      updatedAt: new Date().toISOString(),
    };
    endLiveTurn(session.id);
    const saved = yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env, finished),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    return yield* Effect.promise(() =>
      recordAgentChatUsageOrNote({
        orgId: input.orgId,
        session: saved,
        env: input.env,
        promptTokens,
        completionTokens,
      })
    );
  });
