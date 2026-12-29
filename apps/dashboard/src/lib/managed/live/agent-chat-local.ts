/**
 * Local-model provider for Cloud Agent Chat.
 * Talks to a loopback Ollama / OpenAI-compatible server, or to the org's
 * registered HTTPS clawql-inference endpoint. Does not read credential files.
 */
import { Effect } from "effect";

import { isHostedExecutionBlocked } from "@/lib/managed/live/hosted-execution-guard";
import {
  assertAgentChatLocalModelUrl,
  isLoopbackHostname,
  normalizeLocalInferenceUrl,
} from "@/lib/managed/local-inference-url";
import {
  diagnoseLocalChatFailure,
  lastLocalModelVerifyAt,
  rememberLocalModelVerifySuccess,
  type LocalChatProbe,
} from "@/lib/managed/live/agent-chat-local-sleep";
import {
  LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE,
  loadLocalInferenceEffect,
  localInferenceEndpointWasRemoved,
  registeredLocalInferenceUrl,
} from "@/lib/managed/live/local-inference-store";

export type AgentChatCredentialSource = "org_vault" | "host_env" | "none";

export type AgentChatProviderKind = "local" | "coding-agent" | "cloud-model";

/** Accept a stored or listed provider kind. Unknown values are rejected. */
export function normalizeAgentChatProviderKind(raw: unknown): AgentChatProviderKind | null {
  if (raw === "local" || raw === "coding-agent" || raw === "cloud-model") return raw;
  return null;
}

export type AgentChatProvider = {
  readonly id: string;
  readonly label: string;
  readonly kind: AgentChatProviderKind;
  readonly available: boolean;
  readonly models: readonly string[];
  readonly reason: string | null;
  /** ADR 0022 — where model API keys for this provider come from (never secret values). */
  readonly credentialSource?: AgentChatCredentialSource | null;
  /**
   * OpenAI-compatible base URL for a loopback server or the org registered
   * HTTPS endpoint. Arbitrary remote http is refused.
   */
  readonly baseUrl?: string | null;
};

const PROBE_MS = 1_500;
const TURN_MS = 90_000;

export function localModelBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.CLAWQL_AGENT_CHAT_LOCAL_BASE_URL?.trim() || "http://127.0.0.1:11434";
  return raw.replace(/\/$/, "");
}

export function assertLocalHttpUrl(base: string, registeredHttpsUrl?: string | null): URL {
  return assertAgentChatLocalModelUrl(base, registeredHttpsUrl);
}

/** Loopback base URL when configured and valid; otherwise null (do not invent). */
export function resolvedLocalModelBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  registeredHttpsUrl?: string | null
): string | null {
  try {
    const registered = registeredHttpsUrl?.trim();
    const base = registered ? normalizeLocalInferenceUrl(registered) : localModelBaseUrl(env);
    assertLocalHttpUrl(base, registered ?? null);
    return base;
  } catch {
    return null;
  }
}

export const resolveLocalChatBaseUrlEffect = (input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly orgId?: string | null;
}): Effect.Effect<{ base: string; registeredHttpsUrl: string | null }, Error> =>
  Effect.gen(function* () {
    const env = input.env ?? process.env;
    const orgId = input.orgId?.trim() || null;
    let registeredHttpsUrl: string | null = null;
    if (orgId) {
      const stored = yield* loadLocalInferenceEffect({ orgId, env });
      if (localInferenceEndpointWasRemoved(stored, env)) {
        return yield* Effect.fail(new Error(LOCAL_INFERENCE_ENDPOINT_REMOVED_MESSAGE));
      }
      registeredHttpsUrl = registeredLocalInferenceUrl(stored);
    }
    const base = registeredHttpsUrl ? registeredHttpsUrl : localModelBaseUrl(env);
    assertLocalHttpUrl(base, registeredHttpsUrl);
    return { base, registeredHttpsUrl };
  });

/**
 * A company registers its own local model address, and it may be any address. The browser
 * or phone calls it. A hosted server must not, or customers could use the server to reach
 * its own network. The operator's own address, from the settings, is not a customer's.
 */
function assertServerMayCallLocalModel(
  env: NodeJS.ProcessEnv,
  registeredByCompany: string | null
): void {
  if (registeredByCompany && isHostedExecutionBlocked(env)) {
    throw new Error("The hosted console does not contact local models. Your browser does.");
  }
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const body = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) {
      throw new Error(`Local model request failed (${res.status})`);
    }
    return body;
  } catch (cause) {
    if (controller.signal.aborted) {
      throw Object.assign(new Error("Local model request timed out"), {
        code: "ETIMEDOUT",
        cause,
      });
    }
    throw cause instanceof Error ? cause : new Error(String(cause));
  } finally {
    clearTimeout(timer);
  }
}

function ollamaModels(body: unknown): string[] {
  if (!body || typeof body !== "object" || !("models" in body)) return [];
  const models = (body as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];
  return models
    .map((row) => {
      if (!row || typeof row !== "object") return "";
      const name = (row as { name?: unknown; model?: unknown }).name;
      const model = (row as { model?: unknown }).model;
      if (typeof name === "string" && name.trim()) return name.trim();
      if (typeof model === "string" && model.trim()) return model.trim();
      return "";
    })
    .filter((name) => name.length > 0);
}

function openAiModels(body: unknown): string[] {
  if (!body || typeof body !== "object" || !("data" in body)) return [];
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  return data
    .map((row) => {
      if (!row || typeof row !== "object") return "";
      const id = (row as { id?: unknown }).id;
      return typeof id === "string" ? id.trim() : "";
    })
    .filter((id) => id.length > 0);
}

function unreachableReason(base: string, registeredHttpsUrl: string | null): string {
  try {
    const host = new URL(base).hostname;
    if (registeredHttpsUrl && !isLoopbackHostname(host)) {
      return "This console process could not reach the registered HTTPS endpoint. A hosted server cannot poll a private tailnet name; verify from a browser or phone joined to the mesh.";
    }
  } catch {
    // Fall through to the loopback copy.
  }
  return "No local model server is running on this machine.";
}

export const probeLocalModelProviderEffect = (
  env: NodeJS.ProcessEnv = process.env,
  orgId?: string | null
): Effect.Effect<AgentChatProvider> =>
  Effect.tryPromise({
    try: async () => {
      let base: string;
      let registeredHttpsUrl: string | null = null;
      try {
        const resolved = await Effect.runPromise(resolveLocalChatBaseUrlEffect({ env, orgId }));
        base = resolved.base;
        registeredHttpsUrl = resolved.registeredHttpsUrl;
      } catch (error) {
        return {
          id: "local",
          label: "Local model",
          kind: "local" as const,
          available: false,
          models: [],
          reason: error instanceof Error ? error.message : "Local model URL is not usable",
        };
      }

      try {
        assertServerMayCallLocalModel(env, registeredHttpsUrl);
        const tags = await fetchJson(`${base}/api/tags`, { method: "GET" }, PROBE_MS);
        const models = ollamaModels(tags);
        if (models.length > 0) {
          rememberLocalModelVerifySuccess(base);
          return {
            id: "local",
            label: "Local model",
            kind: "local" as const,
            available: true,
            models,
            reason: null,
            baseUrl: base,
          };
        }
      } catch {
        // Try the OpenAI-compatible list next.
      }

      try {
        assertServerMayCallLocalModel(env, registeredHttpsUrl);
        const listed = await fetchJson(`${base}/v1/models`, { method: "GET" }, PROBE_MS);
        const models = openAiModels(listed);
        if (models.length > 0) {
          rememberLocalModelVerifySuccess(base);
          return {
            id: "local",
            label: "Local model",
            kind: "local" as const,
            available: true,
            models,
            reason: null,
            baseUrl: base,
          };
        }
      } catch {
        // No local server answered.
      }

      if (registeredHttpsUrl && orgId) {
        const stored = await Effect.runPromise(loadLocalInferenceEffect({ orgId, env }));
        if (stored.phoneVerify?.status === "ok" || stored.lastVerify?.status === "ok") {
          const model = stored.selectedModel?.trim() || "qwen4-35b-a3b";
          return {
            id: "local",
            label: "Local model",
            kind: "local" as const,
            available: true,
            models: [model],
            reason:
              "This hosted console cannot reach the private tailnet name. Turns complete from a browser or phone joined to the mesh.",
            baseUrl: base,
          };
        }
      }

      return {
        id: "local",
        label: "Local model",
        kind: "local" as const,
        available: false,
        models: [],
        reason: unreachableReason(base, registeredHttpsUrl),
        baseUrl: base,
      };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        id: "local",
        label: "Local model",
        kind: "local" as const,
        available: false,
        models: [],
        reason: error.message,
      })
    )
  );

function replyFromOllama(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const message = (body as { message?: { content?: unknown } }).message;
  if (typeof message?.content === "string" && message.content.trim()) {
    return message.content.trim();
  }
  return null;
}

function replyFromOpenAi(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!first || typeof first !== "object") return null;
  const content = (first as { message?: { content?: unknown } }).message?.content;
  return typeof content === "string" && content.trim() ? content.trim() : null;
}

export async function completeLocalChat(input: {
  readonly model: string;
  readonly messages: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly env?: NodeJS.ProcessEnv;
  readonly orgId?: string | null;
}): Promise<string> {
  const env = input.env ?? process.env;
  const resolved = await Effect.runPromise(
    resolveLocalChatBaseUrlEffect({ env, orgId: input.orgId })
  );
  const base = resolved.base;
  assertLocalHttpUrl(base, resolved.registeredHttpsUrl);
  assertServerMayCallLocalModel(env, resolved.registeredHttpsUrl);

  let firstFailure: unknown = null;
  try {
    const body = await fetchJson(
      `${base}/api/chat`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.model,
          messages: input.messages,
          stream: false,
        }),
      },
      TURN_MS
    );
    const reply = replyFromOllama(body);
    if (reply) {
      rememberLocalModelVerifySuccess(base);
      return reply;
    }
  } catch (cause) {
    firstFailure = cause;
    // Fall through to the OpenAI-compatible path.
  }

  try {
    const body = await fetchJson(
      `${base}/v1/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.model,
          messages: input.messages,
        }),
      },
      TURN_MS
    );
    const reply = replyFromOpenAi(body);
    if (!reply) {
      throw new Error("The local model returned no text");
    }
    rememberLocalModelVerifySuccess(base);
    return reply;
  } catch (cause) {
    const probe = await probeLocalChatHealth(base);
    throw new Error(
      diagnoseLocalChatFailure({
        error: firstFailure ?? cause,
        base,
        lastSuccessAt: lastLocalModelVerifyAt(base),
        probe,
      })
    );
  }
}

async function probeLocalChatHealth(base: string): Promise<LocalChatProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_MS);
  try {
    const res = await fetch(`${base}/healthz`, { method: "GET", signal: controller.signal });
    return {
      healthOk: res.ok,
      healthStatus: res.status,
      timedOut: false,
      error: null,
    };
  } catch (cause) {
    return {
      healthOk: false,
      healthStatus: null,
      timedOut: controller.signal.aborted,
      error:
        cause instanceof Error
          ? `${cause.message} ${cause.cause instanceof Error ? cause.cause.message : ""}`.trim()
          : String(cause),
    };
  } finally {
    clearTimeout(timer);
  }
}
