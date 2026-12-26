import type { ChatMessage } from "../../gateway.js";
import { readHttpError } from "../../providers/http.js";
import type {
  InferenceCompleteOptions,
  InferenceProviderAdapter,
  ProviderAdapterConfig,
} from "../../providers/types.js";

type OpenAiChatResponse = {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export type OpenAiCompatibleAdapterConfig = ProviderAdapterConfig & {
  /** Registry / model-id provider slug (e.g. deepseek, groq). */
  provider: string;
  /** Env var name shown in credential errors (e.g. DEEPSEEK_API_KEY). */
  apiKeyEnvName?: string;
  /** Extra request headers (OpenRouter attribution, Azure api-version helpers, …). */
  extraHeaders?: Record<string, string>;
  /** OpenAI o-series / reasoning models expect `max_completion_tokens`. */
  completionTokenParam?: "max_tokens" | "max_completion_tokens";
};

export function buildOpenAiCompatibleRequestBody(
  config: OpenAiCompatibleAdapterConfig,
  model: string,
  messages: ChatMessage[],
  options?: InferenceCompleteOptions & { stream?: boolean }
): Record<string, unknown> {
  const body: Record<string, unknown> = { model, messages };
  if (options?.stream) body.stream = true;
  if (options?.temperature !== undefined) body.temperature = options.temperature;
  if (options?.maxTokens !== undefined) {
    const field = config.completionTokenParam ?? "max_tokens";
    body[field] = options.maxTokens;
  }
  if (options?.topP !== undefined) body.top_p = options.topP;
  if (options?.stop !== undefined) body.stop = options.stop;
  if (options?.stream) body.stream_options = { include_usage: true };
  return body;
}

function retryAfterSuffix(res: Response): string {
  const retry = res.headers.get("retry-after")?.trim();
  return retry ? ` retry-after ${retry}` : "";
}

function openAiFinishReason(
  raw: string | null | undefined
): "stop" | "length" | "error" | "unknown" {
  if (raw === "stop") return "stop";
  if (raw === "length" || raw === "max_tokens") return "length";
  return "unknown";
}

async function* parseOpenAiSseStream(
  body: ReadableStream<Uint8Array>,
  options?: {
    readonly onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
    readonly onStreamFinish?: InferenceCompleteOptions["onStreamFinish"];
  }
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finishReason: "stop" | "length" | "error" | "unknown" = "unknown";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let parsed: {
          error?: { message?: string };
          choices?: Array<{
            delta?: { content?: string };
            finish_reason?: string | null;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        try {
          parsed = JSON.parse(payload) as typeof parsed;
        } catch {
          continue;
        }
        if (parsed.error) {
          const message =
            typeof parsed.error.message === "string"
              ? parsed.error.message
              : "stream error from provider";
          options?.onStreamFinish?.({ stopReason: "error", errorMessage: message });
          throw new Error(message);
        }
        if (
          options?.onUsage &&
          parsed.usage &&
          (parsed.usage.prompt_tokens !== undefined || parsed.usage.completion_tokens !== undefined)
        ) {
          options.onUsage({
            inputTokens: parsed.usage.prompt_tokens ?? 0,
            outputTokens: parsed.usage.completion_tokens ?? 0,
          });
        }
        const choiceFinish = parsed.choices?.[0]?.finish_reason;
        if (choiceFinish) {
          finishReason = openAiFinishReason(choiceFinish);
        }
        const text = parsed.choices?.[0]?.delta?.content;
        if (text) yield text;
      }
    }
    options?.onStreamFinish?.({ stopReason: finishReason });
  } finally {
    reader.releaseLock();
  }
}

function missingKeyError(config: OpenAiCompatibleAdapterConfig): Error {
  const envName = config.apiKeyEnvName ?? `${config.provider.toUpperCase()}_API_KEY`;
  return new Error(`${envName} is required for ${config.provider} provider`);
}

function authHeaders(config: OpenAiCompatibleAdapterConfig): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${config.apiKey}`,
    ...(config.extraHeaders ?? {}),
  };
}

function rewriteUpstreamBody(
  upstreamModel: string,
  body: Record<string, unknown>,
  stream: boolean
): Record<string, unknown> {
  return {
    ...body,
    model: upstreamModel,
    stream,
  };
}

/**
 * Shared OpenAI-compatible chat-completions adapter used by OpenAI, OpenRouter,
 * DeepSeek, Groq, Fireworks, Together, Mistral, xAI, and other BYOK upstreams.
 */
export function createOpenAiCompatibleAdapter(
  config: OpenAiCompatibleAdapterConfig
): InferenceProviderAdapter {
  const baseUrl = config.baseUrl.replace(/\/$/, "");
  const provider = config.provider.trim().toLowerCase();

  return {
    provider,
    async complete(model, messages, options) {
      if (!config.apiKey) throw missingKeyError(config);
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: authHeaders(config),
        body: JSON.stringify(buildOpenAiCompatibleRequestBody(config, model, messages, options)),
        signal: options?.signal,
      });
      if (!res.ok) {
        throw new Error(
          `${provider} HTTP ${res.status}${retryAfterSuffix(res)}: ${await readHttpError(res)}`
        );
      }
      const body = (await res.json()) as OpenAiChatResponse & {
        choices?: Array<{ finish_reason?: string | null; message?: { content?: string | null } }>;
      };
      const content = body.choices?.[0]?.message?.content ?? "";
      options?.onStreamFinish?.({
        stopReason: openAiFinishReason(body.choices?.[0]?.finish_reason),
      });
      return {
        content,
        model: body.model ?? model,
        usage:
          body.usage?.prompt_tokens !== undefined || body.usage?.completion_tokens !== undefined
            ? {
                inputTokens: body.usage?.prompt_tokens ?? 0,
                outputTokens: body.usage?.completion_tokens ?? 0,
              }
            : undefined,
      };
    },
    async *streamComplete(model, messages, options) {
      if (!config.apiKey) throw missingKeyError(config);
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: authHeaders(config),
        body: JSON.stringify(
          buildOpenAiCompatibleRequestBody(config, model, messages, { ...options, stream: true })
        ),
        signal: options?.signal,
      });
      if (!res.ok) {
        throw new Error(
          `${provider} HTTP ${res.status}${retryAfterSuffix(res)}: ${await readHttpError(res)}`
        );
      }
      if (!res.body) {
        throw new Error(`${provider} stream response missing body`);
      }
      yield* parseOpenAiSseStream(res.body, {
        onUsage: options?.onUsage,
        onStreamFinish: options?.onStreamFinish,
      });
    },
    async proxyChatCompletion(upstreamModel, body, options) {
      if (!config.apiKey) throw missingKeyError(config);
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: authHeaders(config),
        body: JSON.stringify(rewriteUpstreamBody(upstreamModel, body, false)),
        signal: options?.signal,
      });
      if (!res.ok) {
        throw new Error(
          `${provider} HTTP ${res.status}${retryAfterSuffix(res)}: ${await readHttpError(res)}`
        );
      }
      return (await res.json()) as Record<string, unknown>;
    },
    async proxyChatCompletionStream(upstreamModel, body, options) {
      if (!config.apiKey) throw missingKeyError(config);
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: authHeaders(config),
        body: JSON.stringify(rewriteUpstreamBody(upstreamModel, body, true)),
        signal: options?.signal,
      });
      if (!res.ok) {
        throw new Error(
          `${provider} HTTP ${res.status}${retryAfterSuffix(res)}: ${await readHttpError(res)}`
        );
      }
      if (!res.body) {
        throw new Error(`${provider} stream response missing body`);
      }
      return res.body;
    },
  };
}

export function toOpenAiMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages;
}
