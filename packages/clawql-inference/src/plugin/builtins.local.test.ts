import { describe, expect, it, vi } from "vitest";
import { createProviderRegistry } from "../providers/registry.js";
import {
  OPENAI_COMPAT_LOCAL_PROVIDERS,
  createOpenAiCompatLocalProviderPlugins,
} from "./builtins.js";

describe("local OpenAI-compatible upstreams", () => {
  it("defaults local backends to loopback URLs", () => {
    const byId = Object.fromEntries(OPENAI_COMPAT_LOCAL_PROVIDERS.map((s) => [s.id, s]));
    expect(byId.llamacpp?.defaultBaseUrl).toBe("http://127.0.0.1:8081/v1");
    expect(byId.vllm?.defaultBaseUrl).toBe("http://127.0.0.1:8000/v1");
    expect(byId.muse?.defaultBaseUrl).toBe("http://127.0.0.1:8000/v1");
    expect(byId.hermes?.defaultBaseUrl).toBe("http://127.0.0.1:8642/v1");
    expect(byId.openclaw?.defaultBaseUrl).toBe("http://127.0.0.1:18789/v1");
  });

  it("registers hermes and openclaw from operator env keys only", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        model: "default",
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const registry = createProviderRegistry({
      env: {
        HERMES_API_SERVER_KEY: "hermes-env-key",
        OPENCLAW_GATEWAY_TOKEN: "openclaw-env-token",
        CLAWQL_HERMES_BASE_URL: "http://127.0.0.1:8642/v1",
        CLAWQL_OPENCLAW_BASE_URL: "http://127.0.0.1:18789/v1",
      },
      plugins: createOpenAiCompatLocalProviderPlugins(),
    });

    const hermes = registry.get("hermes");
    const openclaw = registry.get("openclaw");
    expect(hermes).toBeDefined();
    expect(openclaw).toBeDefined();

    await hermes!.complete("default", [{ role: "user", content: "hi" }]);
    await openclaw!.complete("default", [{ role: "user", content: "hi" }]);

    const hermesCall = fetchMock.mock.calls[0];
    const openclawCall = fetchMock.mock.calls[1];
    expect(hermesCall?.[0]).toBe("http://127.0.0.1:8642/v1/chat/completions");
    expect((hermesCall?.[1]?.headers as Record<string, string> | undefined)?.Authorization).toBe(
      "Bearer hermes-env-key"
    );
    expect(openclawCall?.[0]).toBe("http://127.0.0.1:18789/v1/chat/completions");
    expect((openclawCall?.[1]?.headers as Record<string, string> | undefined)?.Authorization).toBe(
      "Bearer openclaw-env-token"
    );

    vi.unstubAllGlobals();
  });

  it("refuses hermes completions when no operator key is set", async () => {
    const registry = createProviderRegistry({
      env: {},
      plugins: createOpenAiCompatLocalProviderPlugins(),
    });
    await expect(
      registry.get("hermes")!.complete("default", [{ role: "user", content: "hi" }])
    ).rejects.toThrow(/CLAWQL_HERMES_API_KEY/);
  });
});
