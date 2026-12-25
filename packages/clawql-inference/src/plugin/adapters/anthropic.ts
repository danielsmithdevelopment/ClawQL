import type { ChatMessage } from "../../gateway.js";
import { readHttpError } from "../../providers/http.js";
import type {
  InferenceCompleteOptions,
  InferenceProviderAdapter,
  ProviderAdapterConfig,
} from "../../providers/types.js";

type AnthropicMessageResponse = {
  model?: string;
  content?: Array<{ type?: string; text?: string }>;
  usage?: { input_tokens?: number; output_tokens?: number };
};

function splitSystem(
  messages: ChatMessage[],
  promptCacheEnabled?: boolean
): {
  system?: string | Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }>;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
} {
  const systemParts: string[] = [];
  const rest: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const message of messages) {
    if (message.role === "system") {
      systemParts.push(message.content);
      continue;
    }
    const role: "user" | "assistant" = message.role === "assistant" ? "assistant" : "user";
    rest.push({ role, content: message.content });
  }
  const systemText = systemParts.length ? systemParts.join("\n\n") : undefined;
  if (!systemText) return { messages: rest };
  if (promptCacheEnabled) {
    return {
      system: [
        {
          type: "text",
          text: systemText,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: rest,
    };
  }
  return { system: systemText, messages: rest };
}

function retryAfterSuffix(res: Response): string {
  const retry = res.headers.get("retry-after")?.trim();
  return retry ? ` retry-after ${retry}` : "";
}

function anthropicHeaders(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  };
}

function requestBody(
  model: string,
  messages: ChatMessage[],
  options: InferenceCompleteOptions | undefined,
  stream: boolean
): Record<string, unknown> {
  const { system, messages: anthropicMessages } = splitSystem(
    messages,
    options?.promptCacheEnabled
  );
  return {
    model,
    max_tokens: options?.maxTokens ?? 4096,
    ...(system ? { system } : {}),
    messages: anthropicMessages,
    ...(stream ? { stream: true } : {}),
  };
}

function anthropicFinishReason(
  raw: string | null | undefined
): "stop" | "length" | "error" | "unknown" {
  if (raw === "end_turn") return "stop";
  if (raw === "max_tokens") return "length";
  return "unknown";
}

async function* parseAnthropicSseStream(
  body: ReadableStream<Uint8Array>,
  options?: {
    readonly onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
    readonly onStreamFinish?: InferenceCompleteOptions["onStreamFinish"];
  }
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let inputTokens = 0;
  let outputTokens = 0;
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
        if (!payload) continue;
        let parsed: {
          type?: string;
          error?: { message?: string };
          delta?: { type?: string; text?: string; stop_reason?: string };
          usage?: { input_tokens?: number; output_tokens?: number };
          message?: { usage?: { input_tokens?: number; output_tokens?: number } };
        };
        try {
          parsed = JSON.parse(payload) as typeof parsed;
        } catch {
          continue;
        }
        if (parsed.type === "error") {
          const message =
            typeof parsed.error?.message === "string"
              ? parsed.error.message
              : "stream error from provider";
          options?.onStreamFinish?.({ stopReason: "error", errorMessage: message });
          throw new Error(message);
        }
        const usage = parsed.usage ?? parsed.message?.usage;
        if (usage) {
          if (usage.input_tokens !== undefined) inputTokens = usage.input_tokens;
          if (usage.output_tokens !== undefined) outputTokens = usage.output_tokens;
          options?.onUsage?.({ inputTokens, outputTokens });
        }
        if (parsed.type === "message_delta" && parsed.delta?.stop_reason) {
          finishReason = anthropicFinishReason(parsed.delta.stop_reason);
        }
        const text = parsed.delta?.text;
        if (parsed.delta?.type === "text_delta" && text) yield text;
      }
    }
    options?.onStreamFinish?.({ stopReason: finishReason });
  } finally {
    reader.releaseLock();
  }
}

export function createAnthropicAdapter(config: ProviderAdapterConfig): InferenceProviderAdapter {
  const baseUrl = config.baseUrl.replace(/\/$/, "");

  return {
    provider: "anthropic",
    async complete(model, messages, options) {
      if (!config.apiKey) {
        throw new Error("ANTHROPIC_API_KEY is required for anthropic provider");
      }
      const res = await fetch(`${baseUrl}/messages`, {
        method: "POST",
        headers: anthropicHeaders(config.apiKey),
        body: JSON.stringify(requestBody(model, messages, options, false)),
        signal: options?.signal,
      });
      if (!res.ok) {
        throw new Error(
          `anthropic HTTP ${res.status}${retryAfterSuffix(res)}: ${await readHttpError(res)}`
        );
      }
      const body = (await res.json()) as AnthropicMessageResponse & { stop_reason?: string };
      options?.onStreamFinish?.({
        stopReason: anthropicFinishReason(body.stop_reason),
      });
      const content =
        body.content?.find((block) => block.type === "text")?.text ??
        body.content?.map((block) => block.text ?? "").join("") ??
        "";
      return {
        content,
        model: body.model ?? model,
        usage:
          body.usage?.input_tokens !== undefined || body.usage?.output_tokens !== undefined
            ? {
                inputTokens: body.usage?.input_tokens ?? 0,
                outputTokens: body.usage?.output_tokens ?? 0,
              }
            : undefined,
      };
    },
    async *streamComplete(model, messages, options) {
      if (!config.apiKey) {
        throw new Error("ANTHROPIC_API_KEY is required for anthropic provider");
      }
      const res = await fetch(`${baseUrl}/messages`, {
        method: "POST",
        headers: anthropicHeaders(config.apiKey),
        body: JSON.stringify(requestBody(model, messages, options, true)),
        signal: options?.signal,
      });
      if (!res.ok) {
        throw new Error(
          `anthropic HTTP ${res.status}${retryAfterSuffix(res)}: ${await readHttpError(res)}`
        );
      }
      if (!res.body) {
        throw new Error("anthropic stream response missing body");
      }
      yield* parseAnthropicSseStream(res.body, {
        onUsage: options?.onUsage,
        onStreamFinish: options?.onStreamFinish,
      });
    },
  };
}
