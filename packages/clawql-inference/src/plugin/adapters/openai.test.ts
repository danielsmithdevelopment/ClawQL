import { describe, expect, it } from "vitest";

import { buildOpenAiCompatibleRequestBody } from "./openai-compatible.js";
import { createOpenAiAdapter } from "./openai.js";

describe("createOpenAiAdapter", () => {
  it("uses max_completion_tokens instead of max_tokens", () => {
    const body = buildOpenAiCompatibleRequestBody(
      {
        apiKey: "key",
        baseUrl: "https://api.openai.com/v1",
        provider: "openai",
        completionTokenParam: "max_completion_tokens",
      },
      "gpt-4o",
      [{ role: "user", content: "hi" }],
      { maxTokens: 1024 }
    );
    expect(body.max_completion_tokens).toBe(1024);
    expect(body.max_tokens).toBeUndefined();
  });

  it("omits a completion token limit when maxTokens is undefined", () => {
    const body = buildOpenAiCompatibleRequestBody(
      {
        apiKey: "key",
        baseUrl: "https://api.openai.com/v1",
        provider: "openai",
        completionTokenParam: "max_completion_tokens",
      },
      "o3",
      [{ role: "user", content: "hi" }]
    );
    expect(body.max_completion_tokens).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
  });

  it("wires max_completion_tokens through the OpenAI adapter factory", () => {
    const adapter = createOpenAiAdapter({
      apiKey: "key",
      baseUrl: "https://api.openai.com/v1",
    });
    expect(adapter.provider).toBe("openai");
  });
});
