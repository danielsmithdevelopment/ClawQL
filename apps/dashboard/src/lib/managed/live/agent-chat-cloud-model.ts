/**
 * Cloud-model Agent Chat turns.
 * Each org uses its own vault key. The key is passed into the adapter config
 * and is never written to process.env, the journal, logs, or error text.
 */
import { recordAgentTurnMetric } from "clawql-api";
import { readJsonObjectFile, updateJsonObject } from "clawql-core";
import {
  createAnthropicAdapter,
  createOpenAiAdapter,
  createOpenAiCompatibleAdapter,
  inferenceSecretPolicyBlock,
} from "clawql-inference/plugin";
import { Effect } from "effect";

import { applyTurnContextToMessages } from "@/lib/managed/live/agent-chat-context";
import { resolveManagedStorePathEffect } from "@/lib/managed/org-home";
import { AGENT_CHAT_RULE } from "@/lib/managed/live/agent-chat-governance";
import type { AgentChatProvider } from "@/lib/managed/live/agent-chat-local";
import {
  resolveAgentChatModelSecretsEffect,
  type AgentChatModelEnvKey,
} from "@/lib/managed/live/agent-chat-model-secrets";
import {
  clearCloudTurnSignalEffect,
  CLOUD_TURN_HEARTBEAT_WRITE_MS,
  readCloudTurnSignalEffect,
  touchCloudTurnHeartbeatEffect,
} from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import {
  attachLiveCancel,
  endLiveTurn,
  liveTurnStopped,
} from "@/lib/managed/live/agent-chat-runtime";
import {
  clearAgentChatPartialEffect,
  flushAgentChatPartialEffect,
  noteAgentChatDeltaEffect,
  readAgentChatPartialEffect,
} from "@/lib/managed/live/runner-channel-partials";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  getAgentChatSessionEffect,
  type AgentChatSession,
  type TurnSource,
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
export const CUT_OFF_LABEL = "Cut off";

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
const MODEL_LIST_FAIL_TTL_MS = 60 * 1000;
const MODEL_LIST_FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_CONVERSATION_MESSAGE_LIMIT = 200;
const DEFAULT_CONVERSATION_CHAR_LIMIT = 512_000;
export const CHARS_PER_CONTEXT_TOKEN = 4;
const MIN_STREAM_OUTPUT_CONTEXT_TOKENS = 256;
const DEFAULT_STREAM_IDLE_MS = 90_000;
const CLOUD_TURN_STOP_POLL_MS = 1_000;
const DEFAULT_CLOUD_OUTPUT_MAX_TOKENS = 4_096;

type ModelListCacheEntry = {
  readonly models: string[];
  readonly fetchedAt: string;
  readonly failedAt?: string;
  readonly contextTokensByModel?: Record<string, number>;
  readonly outputTokensByModel?: Record<string, number>;
};

type ModelListCache = {
  version: 1;
  providers: Record<string, ModelListCacheEntry>;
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

function streamIdleTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.CLAWQL_AGENT_CHAT_CLOUD_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STREAM_IDLE_MS;
}

export type CloudConversationLimits = {
  readonly messageLimit: number;
  readonly charLimit: number;
};

export function conversationLimitsForModel(input: {
  readonly modelId: string;
  readonly cacheEntry?: ModelListCacheEntry | null;
}): CloudConversationLimits {
  const contextTokens = input.cacheEntry?.contextTokensByModel?.[input.modelId.trim()];
  const charLimit =
    typeof contextTokens === "number" && contextTokens > 0
      ? Math.max(32_000, Math.floor(contextTokens * CHARS_PER_CONTEXT_TOKEN * 0.75))
      : DEFAULT_CONVERSATION_CHAR_LIMIT;
  return {
    messageLimit: DEFAULT_CONVERSATION_MESSAGE_LIMIT,
    charLimit,
  };
}

export function sessionStopRequested(session: AgentChatSession): boolean {
  return Boolean(session.turnStopRequestedAt?.trim());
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
    /too long|context.?length|maximum context|prompt is too long|exceeds?(?:\s+the)?\s+(?:context(?:\s+limit)?|maximum context)/i.test(
      text
    ) ||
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

export function providerContextTokensFromModelRow(
  row: Record<string, unknown>
): number | undefined {
  const candidates = [
    row.max_input_tokens,
    row.maxInputTokens,
    row.context_window,
    row.contextWindow,
    row.max_context_tokens,
    row.maxContextTokens,
  ];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function outputTokensFromRow(row: Record<string, unknown>): number | undefined {
  const candidates = [row.max_tokens, row.maxTokens];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

type ParsedProviderModels = {
  readonly models: string[];
  readonly contextTokensByModel: Record<string, number>;
  readonly outputTokensByModel: Record<string, number>;
};

function parseOpenAiModels(body: unknown): ParsedProviderModels {
  if (!body || typeof body !== "object" || !("data" in body)) {
    return { models: [], contextTokensByModel: {}, outputTokensByModel: {} };
  }
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data))
    return { models: [], contextTokensByModel: {}, outputTokensByModel: {} };
  const models: string[] = [];
  const contextTokensByModel: Record<string, number> = {};
  const outputTokensByModel: Record<string, number> = {};
  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    models.push(id);
    const context = providerContextTokensFromModelRow(item);
    if (context) contextTokensByModel[id] = context;
    const output = outputTokensFromRow(item);
    if (output) outputTokensByModel[id] = output;
  }
  return { models, contextTokensByModel, outputTokensByModel };
}

function parseAnthropicModels(body: unknown): ParsedProviderModels {
  if (!body || typeof body !== "object")
    return { models: [], contextTokensByModel: {}, outputTokensByModel: {} };
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data))
    return { models: [], contextTokensByModel: {}, outputTokensByModel: {} };
  const models: string[] = [];
  const contextTokensByModel: Record<string, number> = {};
  const outputTokensByModel: Record<string, number> = {};
  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    models.push(id);
    const context = providerContextTokensFromModelRow(item);
    if (context) contextTokensByModel[id] = context;
    const output = outputTokensFromRow(item);
    if (output) outputTokensByModel[id] = output;
  }
  return { models, contextTokensByModel, outputTokensByModel };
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
        try: () => readJsonObjectFile(path, env),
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
  readonly contextTokensByModel?: Record<string, number>;
  readonly outputTokensByModel?: Record<string, number>;
  readonly failed?: boolean;
}): Effect.Effect<void, never> =>
  Effect.gen(function* () {
    const path = yield* cachePathEffect(input.orgId, input.env).pipe(
      Effect.orElseSucceed(() => "")
    );
    if (!path) return;
    const now = new Date().toISOString();
    yield* Effect.tryPromise({
      try: () =>
        updateJsonObject(
          path,
          (raw) => {
            const current =
              raw && raw.version === 1 && raw.providers && typeof raw.providers === "object"
                ? (raw as ModelListCache)
                : ({ version: 1 as const, providers: {} } satisfies ModelListCache);
            const prior = current.providers[input.providerId];
            const nextEntry: ModelListCacheEntry = input.failed
              ? {
                  models: prior?.models ?? [],
                  fetchedAt: prior?.fetchedAt ?? now,
                  failedAt: now,
                  contextTokensByModel: prior?.contextTokensByModel,
                  outputTokensByModel: prior?.outputTokensByModel,
                }
              : {
                  models: [...input.models],
                  fetchedAt: now,
                  contextTokensByModel: input.contextTokensByModel,
                  outputTokensByModel: input.outputTokensByModel,
                };
            return {
              version: 1,
              providers: {
                ...current.providers,
                [input.providerId]: nextEntry,
              },
            } satisfies ModelListCache;
          },
          input.env
        ),
      catch: () => undefined,
    }).pipe(Effect.orElseSucceed(() => undefined));
  });

type ProviderModelList = {
  readonly models: readonly string[];
  readonly contextTokensByModel: Record<string, number>;
  readonly outputTokensByModel: Record<string, number>;
};

const fetchProviderModelsEffect = (input: {
  readonly spec: CloudModelSpec;
  readonly apiKey: string;
  readonly env: NodeJS.ProcessEnv;
}): Effect.Effect<ProviderModelList, Error> =>
  Effect.tryPromise({
    try: async () => {
      const base = cloudModelBaseUrl(input.spec, input.env);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MODEL_LIST_FETCH_TIMEOUT_MS);
      timer.unref?.();
      try {
        const headers: Record<string, string> =
          input.spec.adapter === "anthropic"
            ? {
                "x-api-key": input.apiKey,
                "anthropic-version": "2023-06-01",
              }
            : { Authorization: `Bearer ${input.apiKey}` };
        const res = await fetch(`${base}/models`, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const body = (await res.json()) as unknown;
        const parsed =
          input.spec.adapter === "anthropic" ? parseAnthropicModels(body) : parseOpenAiModels(body);
        if (parsed.models.length === 0) throw new Error("empty model list");
        return parsed;
      } finally {
        clearTimeout(timer);
      }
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
    const pendingFetches: Array<{
      readonly spec: CloudModelSpec;
      readonly orgKey: { readonly key: string; readonly envKey: AgentChatModelEnvKey };
    }> = [];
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
      pendingFetches.push({ spec, orgKey });
    }

    const settled = yield* Effect.all(
      pendingFetches.map((item) =>
        Effect.gen(function* () {
          const cached = cache?.providers[item.spec.id];
          const failedRecently =
            cached?.failedAt && Date.now() - Date.parse(cached.failedAt) < MODEL_LIST_FAIL_TTL_MS;
          if (failedRecently) {
            return {
              spec: item.spec,
              row: {
                id: item.spec.id,
                label: item.spec.label,
                kind: "cloud-model" as const,
                available: true,
                models: cached?.models ?? [],
                reason: CLOUD_MODEL_LIST_FAILED,
                credentialSource: "org_vault" as const,
              },
            };
          }
          const fresh =
            cached &&
            Array.isArray(cached.models) &&
            cached.models.length > 0 &&
            Date.now() - Date.parse(cached.fetchedAt) < MODEL_LIST_TTL_MS;
          if (fresh && cached) {
            return {
              spec: item.spec,
              row: {
                id: item.spec.id,
                label: item.spec.label,
                kind: "cloud-model" as const,
                available: true,
                models: cached.models,
                reason: null,
                credentialSource: "org_vault" as const,
              },
            };
          }
          const listed = yield* fetchProviderModelsEffect({
            spec: item.spec,
            apiKey: item.orgKey.key,
            env,
          }).pipe(Effect.result);
          if (listed._tag === "Success") {
            yield* writeModelCacheEffect({
              orgId: orgId!,
              env,
              providerId: item.spec.id,
              models: listed.success.models,
              contextTokensByModel: listed.success.contextTokensByModel,
              outputTokensByModel: listed.success.outputTokensByModel,
            });
            return {
              spec: item.spec,
              row: {
                id: item.spec.id,
                label: item.spec.label,
                kind: "cloud-model" as const,
                available: true,
                models: [...listed.success.models],
                reason: null,
                credentialSource: "org_vault" as const,
              },
            };
          }
          yield* writeModelCacheEffect({
            orgId: orgId!,
            env,
            providerId: item.spec.id,
            models: cached?.models ?? [],
            failed: true,
          });
          return {
            spec: item.spec,
            row: {
              id: item.spec.id,
              label: item.spec.label,
              kind: "cloud-model" as const,
              available: true,
              models: cached?.models ?? [],
              reason: CLOUD_MODEL_LIST_FAILED,
              credentialSource: "org_vault" as const,
            },
          };
        })
      ),
      { concurrency: "unbounded" }
    );
    for (const item of settled) rows.push(item.row);
    return rows;
  });

export function historyForCloudModel(
  session: AgentChatSession,
  limits: CloudConversationLimits = {
    messageLimit: DEFAULT_CONVERSATION_MESSAGE_LIMIT,
    charLimit: DEFAULT_CONVERSATION_CHAR_LIMIT,
  }
): {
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
  while (kept.length > limits.messageLimit) {
    kept = kept.slice(1);
    dropped = true;
  }
  while (kept.reduce((sum, row) => sum + row.content.length, 0) > limits.charLimit) {
    if (kept.length <= 1) break;
    kept = kept.slice(1);
    dropped = true;
  }
  while (kept.length > 0 && kept[0].role === "assistant") {
    kept = kept.slice(1);
    dropped = true;
  }
  return { messages: kept, dropped };
}

export function trimCloudSessionOldestHalf(session: AgentChatSession): AgentChatSession {
  const chat = session.messages.filter(
    (message) => message.role === "operator" || message.role === "agent"
  );
  if (chat.length <= 1) return session;
  const dropCount = Math.max(1, Math.floor(chat.length / 2));
  const dropIds = new Set(chat.slice(0, dropCount).map((message) => message.id));
  return {
    ...session,
    messages: session.messages.filter((message) => !dropIds.has(message.id)),
  };
}

export function estimateCloudConversationContextTokens(
  messages: readonly { readonly content: string }[]
): number {
  const chars = messages.reduce((sum, row) => sum + row.content.length, 0);
  return Math.ceil(chars / CHARS_PER_CONTEXT_TOKEN);
}

export function conversationTooLongFromError(error: unknown): boolean {
  return /too long/i.test(cloudModelErrorMessage({ error }));
}

function readCloudStreamFinish(
  reason: "stop" | "length" | "error" | "unknown",
  errorMessage: string | undefined
): {
  readonly reason: "stop" | "length" | "error" | "unknown";
  readonly errorMessage: string | undefined;
} {
  return { reason, errorMessage };
}

export function cloudStreamMaxTokensForModel(input: {
  readonly providerId: CloudModelProviderId;
  readonly modelId: string;
  readonly cacheEntry?: ModelListCacheEntry | null;
  readonly conversationMessages?: readonly { readonly content: string }[];
}): number | undefined {
  const modelKey = input.modelId.trim();
  const listedOutput = input.cacheEntry?.outputTokensByModel?.[modelKey];
  const contextTokens = input.cacheEntry?.contextTokensByModel?.[modelKey];
  let outputCap: number | undefined;
  if (typeof listedOutput === "number" && listedOutput > 0) {
    outputCap = listedOutput;
  } else if (input.providerId === "anthropic") {
    outputCap = DEFAULT_CLOUD_OUTPUT_MAX_TOKENS;
  } else {
    return undefined;
  }
  if (typeof contextTokens !== "number" || contextTokens <= 0) return outputCap;
  const used = input.conversationMessages
    ? estimateCloudConversationContextTokens(input.conversationMessages)
    : 0;
  const remaining = Math.max(MIN_STREAM_OUTPUT_CONTEXT_TOKENS, contextTokens - used);
  return Math.min(outputCap, remaining);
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

function streamIdleSignals(idleMs: number): {
  readonly controller: AbortController;
  readonly bump: () => void;
  readonly idleTimedOut: () => boolean;
  readonly dispose: () => void;
} {
  const controller = new AbortController();
  let idleTimedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bump = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      idleTimedOut = true;
      controller.abort();
    }, idleMs);
    timer.unref?.();
  };
  bump();
  return {
    controller,
    bump,
    idleTimedOut: () => idleTimedOut,
    dispose: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

async function cloudTurnShouldStop(input: {
  readonly sessionId: string;
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<boolean> {
  if (liveTurnStopped(input.sessionId)) return true;
  const signal = await Effect.runPromise(
    readCloudTurnSignalEffect({
      orgId: input.orgId,
      sessionId: input.sessionId,
      env: input.env,
    })
  );
  return Boolean(signal?.turnStopRequestedAt?.trim());
}

export const completeCloudModelAgentChatTurnEffect = (input: {
  readonly orgId: string;
  readonly actor: string;
  readonly env: NodeJS.ProcessEnv;
  readonly session: AgentChatSession;
  readonly provider: AgentChatProvider;
  readonly modelId: string;
  readonly turnContextText?: string | null;
  readonly turnSources?: readonly TurnSource[];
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

    const modelCache = yield* readModelCacheEffect(input.orgId, input.env);
    const limits = conversationLimitsForModel({
      modelId: input.modelId,
      cacheEntry: modelCache.providers[spec.id],
    });
    yield* clearCloudTurnSignalEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    });
    yield* touchCloudTurnHeartbeatEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    });

    const secretMessages = applyTurnContextToMessages(
      historyForCloudModel(session, limits).messages,
      input.turnContextText
    );
    const secretBlock = inferenceSecretPolicyBlock(secretMessages);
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

    session = { ...session, keySource: "org", turnStopRequestedAt: null };
    const adapter = createAdapter(spec, orgKey.key, input.env);
    const messageId = `cloud_${session.id}`;
    let seq = 0;
    let partial = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let streamFinishReason: "stop" | "length" | "error" | "unknown" = "unknown";
    let streamFinishError: string | undefined;
    let tooLongRetried = false;
    let streamed:
      { readonly _tag: "Success" } | { readonly _tag: "Failure"; readonly failure: Error } = {
      _tag: "Success",
    };
    let idle = streamIdleSignals(streamIdleTimeoutMs(input.env));

    streamAttempt: while (true) {
      const history = historyForCloudModel(session, limits);
      if (history.dropped) {
        const already = session.messages.some(
          (message) => message.text === OLDER_MESSAGES_LEFT_OUT
        );
        if (!already) {
          session = appendAgentChatMessage(session, "system", OLDER_MESSAGES_LEFT_OUT);
          yield* Effect.tryPromise({
            try: () => saveSession(input.orgId, input.env, session),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
        }
      }
      const chatMessages = applyTurnContextToMessages(history.messages, input.turnContextText);
      const streamMaxTokens = cloudStreamMaxTokensForModel({
        providerId: spec.id,
        modelId: input.modelId,
        cacheEntry: modelCache.providers[spec.id],
        conversationMessages: chatMessages,
      });
      partial = "";
      seq = 0;
      promptTokens = 0;
      completionTokens = 0;
      streamFinishReason = "unknown";
      streamFinishError = undefined;
      idle.dispose();
      idle = streamIdleSignals(streamIdleTimeoutMs(input.env));
      attachLiveCancel(session.id, async () => {
        idle.controller.abort();
      });
      if (
        yield* Effect.promise(() =>
          cloudTurnShouldStop({ sessionId: session.id, orgId: input.orgId, env: input.env })
        )
      ) {
        idle.controller.abort();
      }

      streamed = yield* Effect.tryPromise({
        try: async () => {
          const finishHook = (info: {
            readonly stopReason: "stop" | "length" | "error" | "unknown";
            readonly errorMessage?: string;
          }) => {
            streamFinishReason = info.stopReason;
            if (info.errorMessage) streamFinishError = info.errorMessage;
          };
          let stopPollInFlight = false;
          let lastHeartbeatWriteMs = Date.now();
          const stopPoll = setInterval(() => {
            if (stopPollInFlight) return;
            stopPollInFlight = true;
            void (async () => {
              try {
                const shouldStop = await cloudTurnShouldStop({
                  sessionId: session.id,
                  orgId: input.orgId,
                  env: input.env,
                });
                if (shouldStop) idle.controller.abort();
                const now = Date.now();
                if (now - lastHeartbeatWriteMs >= CLOUD_TURN_HEARTBEAT_WRITE_MS) {
                  lastHeartbeatWriteMs = now;
                  await Effect.runPromise(
                    touchCloudTurnHeartbeatEffect({
                      orgId: input.orgId,
                      sessionId: session.id,
                      env: input.env,
                    })
                  );
                }
              } catch {
                // Ignore stop-poll errors; the turn still ends on idle/abort.
              }
            })().finally(() => {
              stopPollInFlight = false;
            });
          }, CLOUD_TURN_STOP_POLL_MS);
          stopPoll.unref?.();
          try {
            const completionOptions = {
              signal: idle.controller.signal,
              ...(streamMaxTokens !== undefined ? { maxTokens: streamMaxTokens } : {}),
              onUsage: (usage: { inputTokens: number; outputTokens: number }) => {
                promptTokens = usage.inputTokens;
                completionTokens = usage.outputTokens;
              },
              onStreamFinish: finishHook,
            };
            if (adapter.streamComplete) {
              for await (const delta of adapter.streamComplete(
                input.modelId,
                chatMessages,
                completionOptions
              )) {
                if (liveTurnStopped(session.id) || idle.controller.signal.aborted) break;
                partial += delta;
                seq += 1;
                idle.bump();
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
            const completed = await adapter.complete(
              input.modelId,
              chatMessages,
              completionOptions
            );
            partial = completed.content;
            promptTokens = completed.usage?.inputTokens ?? 0;
            completionTokens = completed.usage?.outputTokens ?? 0;
            seq += 1;
            idle.bump();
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
          } finally {
            clearInterval(stopPoll);
          }
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }).pipe(Effect.result);

      if (
        streamed._tag === "Failure" &&
        conversationTooLongFromError(streamed.failure) &&
        !tooLongRetried
      ) {
        tooLongRetried = true;
        session = trimCloudSessionOldestHalf(session);
        if (!session.messages.some((message) => message.text === OLDER_MESSAGES_LEFT_OUT)) {
          session = appendAgentChatMessage(session, "system", OLDER_MESSAGES_LEFT_OUT);
        }
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, session),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        continue streamAttempt;
      }
      break streamAttempt;
    }

    idle.dispose();
    yield* flushAgentChatPartialEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const storedPartial = yield* readAgentChatPartialEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => null));
    const reply = (partial || storedPartial?.text || "").trim();

    const current =
      (yield* getAgentChatSessionEffect({
        id: session.id,
        orgId: input.orgId,
        env: input.env,
      })) ?? session;
    const stopSignal = yield* readCloudTurnSignalEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    });
    const userStopped =
      liveTurnStopped(session.id) ||
      sessionStopRequested(current) ||
      Boolean(stopSignal?.turnStopRequestedAt?.trim());
    const idleCutOff = idle.idleTimedOut() && reply.length > 0;
    // The finish hook assigns these inside the stream callback. Read them through
    // a function so TypeScript does not keep the "unknown" value set before the stream.
    const streamFinish = readCloudStreamFinish(streamFinishReason, streamFinishError);
    const lengthCutOff = streamFinish.reason === "length";
    const streamErrorCutOff = streamFinish.reason === "error" && reply.length > 0;
    const missingStopReason =
      reply.length > 0 &&
      streamed._tag === "Success" &&
      streamFinish.reason !== "stop" &&
      !userStopped &&
      !idleCutOff &&
      !lengthCutOff;
    const abruptEnd =
      reply.length > 0 &&
      streamed._tag === "Failure" &&
      streamFinish.reason !== "error" &&
      streamFinish.reason !== "stop";
    const cutOff =
      !userStopped &&
      (idleCutOff || lengthCutOff || streamErrorCutOff || missingStopReason || abruptEnd);
    const streamErrorReason =
      streamFinish.errorMessage?.trim() ||
      (streamed._tag === "Failure"
        ? cloudModelErrorMessage({ error: streamed.failure, secrets: [orgKey.key] })
        : "");

    if (streamed._tag === "Failure") {
      const error = streamed.failure;
      if (!userStopped && streamFinish.reason === "error" && reply) {
        // Mid-stream provider error: keep partial text and fall through as cut off.
      } else if (!userStopped && streamFinish.reason === "error") {
        yield* clearAgentChatPartialEffect({
          orgId: input.orgId,
          sessionId: session.id,
          env: input.env,
        }).pipe(Effect.orElseSucceed(() => undefined));
        endLiveTurn(session.id);
        yield* clearCloudTurnSignalEffect({
          orgId: input.orgId,
          sessionId: session.id,
          env: input.env,
        });
        const reason = cloudModelErrorMessage({
          error,
          secrets: [orgKey.key],
        });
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
          turnStopRequestedAt: null,
          updatedAt: new Date().toISOString(),
        };
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, blocked),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        return yield* Effect.fail(new Error(reason));
      }
      if (!userStopped && !idleCutOff && !reply) {
        yield* clearAgentChatPartialEffect({
          orgId: input.orgId,
          sessionId: session.id,
          env: input.env,
        }).pipe(Effect.orElseSucceed(() => undefined));
        endLiveTurn(session.id);
        yield* clearCloudTurnSignalEffect({
          orgId: input.orgId,
          sessionId: session.id,
          env: input.env,
        });
        const reason = cloudModelErrorMessage({
          error,
          secrets: [orgKey.key],
          timedOut: idle.idleTimedOut(),
        });
        recordAgentTurnMetric({
          turnType: "cloud_model",
          outcome: idle.idleTimedOut() ? "timeout" : "error",
        });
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
          turnStopRequestedAt: null,
          updatedAt: new Date().toISOString(),
        };
        yield* Effect.tryPromise({
          try: () => saveSession(input.orgId, input.env, blocked),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        return yield* Effect.fail(new Error(reason));
      }
    }

    yield* clearAgentChatPartialEffect({
      orgId: input.orgId,
      sessionId: session.id,
      seq,
      env: input.env,
    }).pipe(Effect.orElseSucceed(() => undefined));

    if (userStopped) {
      recordAgentTurnMetric({ turnType: "cloud_model", outcome: "cancelled" });
      const stoppedSession = {
        ...appendAgentChatActivity(
          appendAgentChatMessage(
            reply
              ? appendAgentChatMessage(current, "agent", reply, { sources: input.turnSources })
              : current,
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
        pendingTurnSources: null,
        keySource: "org" as const,
        turnStopRequestedAt: null,
        updatedAt: new Date().toISOString(),
      };
      endLiveTurn(session.id);
      yield* clearCloudTurnSignalEffect({
        orgId: input.orgId,
        sessionId: session.id,
        env: input.env,
      });
      return yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, stoppedSession),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
    }

    if (!reply) {
      recordAgentTurnMetric({ turnType: "cloud_model", outcome: "error" });
      endLiveTurn(session.id);
      yield* clearCloudTurnSignalEffect({
        orgId: input.orgId,
        sessionId: session.id,
        env: input.env,
      });
      const reason = "The model provider returned an empty reply.";
      const blocked = {
        ...appendAgentChatMessage(current, "system", reason),
        status: "blocked" as const,
        reason,
        pendingPermission: null,
        turnStopRequestedAt: null,
        updatedAt: new Date().toISOString(),
      };
      yield* Effect.tryPromise({
        try: () => saveSession(input.orgId, input.env, blocked),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return yield* Effect.fail(new Error(reason));
    }

    let withReply = appendAgentChatMessage(current, "agent", reply, {
      sources: input.turnSources,
    });
    withReply = { ...withReply, pendingTurnSources: null };
    if (cutOff) {
      if (streamErrorReason && streamFinish.reason === "error") {
        withReply = appendAgentChatMessage(withReply, "system", streamErrorReason);
      }
      withReply = appendAgentChatMessage(withReply, "system", CUT_OFF_LABEL);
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
        withReply,
        "status",
        cutOff ? CUT_OFF_LABEL : "Cloud turn completed",
        cutOff ? CUT_OFF_LABEL : `${input.provider.label} · ${input.modelId}`,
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
      turnStopRequestedAt: null,
      updatedAt: new Date().toISOString(),
    };
    endLiveTurn(session.id);
    yield* clearCloudTurnSignalEffect({
      orgId: input.orgId,
      sessionId: session.id,
      env: input.env,
    });
    const saved = yield* Effect.tryPromise({
      try: () => saveSession(input.orgId, input.env, finished),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
    recordAgentTurnMetric({ turnType: "cloud_model", outcome: "ok" });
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
