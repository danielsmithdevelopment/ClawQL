import { afterEach, describe, expect, it, vi } from "vitest";

import { seedState } from "../../../scripts/testing/postgres-state/state-store.mjs";
import { ConfiguredInferenceGateway } from "./gateway.js";
import { createOpenAiAdapter } from "./plugin/adapters/openai.js";

describe("ConfiguredInferenceGateway", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes openai/model ids through the openai adapter", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        model: "gpt-4o",
        choices: [{ message: { content: "hello from gateway" } }],
        usage: { prompt_tokens: 3, completion_tokens: 5 },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const gateway = new ConfiguredInferenceGateway(
      new Map([
        [
          "openai",
          createOpenAiAdapter({ apiKey: "test-key", baseUrl: "https://api.openai.com/v1" }),
        ],
      ])
    );

    const result = await gateway.complete({
      model: "openai/gpt-4o",
      messages: [{ role: "user", content: "hi" }],
      correlationId: "corr-1",
    });

    expect(result.content).toBe("hello from gateway");
    expect(result.model).toBe("openai/gpt-4o");
    expect(result.correlationId).toBe("corr-1");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not send local-only document text to a cloud model", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        model: "gpt-4o",
        choices: [{ message: { content: "should-not-run" } }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = new ConfiguredInferenceGateway(
      new Map([
        [
          "openai",
          createOpenAiAdapter({ apiKey: "test-key", baseUrl: "https://api.openai.com/v1" }),
        ],
      ])
    );
    await expect(
      gateway.complete({
        model: "openai/gpt-4o",
        messages: [{ role: "user", content: "source:untrusted-upload uniqDocWordT24aGw" }],
      })
    ).rejects.toThrow(/did not use them/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("loads the document policy for the request org", async () => {
    const { mkdir, mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { runWithMcpRequestContext } = await import("clawql-core");
    const home = await mkdtemp(join(tmpdir(), "clawql-gw-org-"));
    const dir = join(home, "orgs", "org-allow", "Dashboard");
    await mkdir(dir, { recursive: true });
    await seedState(
      join(dir, "data-policy.json"),
      {
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["openai"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      },
      { CLAWQL_HOME: home }
    );
    const prevHome = process.env.CLAWQL_HOME;
    const prevMt = process.env.CLAWQL_MANAGED_MULTI_TENANT;
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        model: "gpt-4o",
        choices: [{ message: { content: "allowed" } }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = new ConfiguredInferenceGateway(
      new Map([
        [
          "openai",
          createOpenAiAdapter({ apiKey: "test-key", baseUrl: "https://api.openai.com/v1" }),
        ],
      ])
    );
    try {
      const allowed = await runWithMcpRequestContext({ orgId: "org-allow" }, () =>
        gateway.complete({
          model: "openai/gpt-4o",
          messages: [{ role: "user", content: "source:untrusted-upload org-word" }],
        })
      );
      expect(allowed.content).toBe("allowed");
      await expect(
        runWithMcpRequestContext({ orgId: "org-deny" }, () =>
          gateway.complete({
            model: "openai/gpt-4o",
            messages: [{ role: "user", content: "source:untrusted-upload org-word" }],
          })
        )
      ).rejects.toThrow(/did not use them/);
    } finally {
      if (prevHome === undefined) delete process.env.CLAWQL_HOME;
      else process.env.CLAWQL_HOME = prevHome;
      if (prevMt === undefined) delete process.env.CLAWQL_MANAGED_MULTI_TENANT;
      else process.env.CLAWQL_MANAGED_MULTI_TENANT = prevMt;
    }
  });
});
