import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { saveSession } from "@/lib/managed/live/agent-chat-turn/save";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
} from "@/lib/managed/live/agent-session-journal";

async function liveEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await mkdtemp(join(tmpdir(), "clawql-session-merge-"));
  const env = {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
  };
  delete env.CLAWQL_STATE_DATABASE_URL;
  delete env.CLAWQL_STATE_DATABASE_ADMIN_URL;
  delete env.CLAWQL_STATE_SYSTEM_DATABASE_URL;
  return env;
}

describe("Agent Chat session merge", () => {
  it("keeps a shared stop request when a stale working save arrives", async () => {
    const env = await liveEnv();
    const created = createAgentChatSession({
      title: "Cloud stop",
      codingAgent: null,
      providerId: "openai",
      providerLabel: "OpenAI",
      modelId: "cloud-test-model",
    });
    await saveSession("org_live", env, { ...created, status: "working" });
    const stopAt = "2026-12-25T20:00:00.000Z";
    await saveSession("org_live", env, {
      ...created,
      status: "working",
      turnStopRequestedAt: stopAt,
    });
    const stale = await saveSession("org_live", env, {
      ...created,
      status: "working",
      turnStopRequestedAt: null,
    });
    expect(stale.turnStopRequestedAt).toBe(stopAt);

    const finished = await saveSession("org_live", env, {
      ...created,
      status: "idle",
      turnStopRequestedAt: null,
    });
    expect(finished.turnStopRequestedAt).toBeNull();
    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: created.id, orgId: "org_live", env })
    );
    expect(loaded?.turnStopRequestedAt).toBeNull();
  });

  it("keeps usedPrivateNote and keySource when a later save omits them", async () => {
    const env = await liveEnv();
    const created = createAgentChatSession({
      title: "Private cloud",
      codingAgent: null,
      providerId: "openai",
      providerLabel: "OpenAI",
      modelId: "cloud-test-model",
    });
    await saveSession("org_live", env, {
      ...created,
      usedPrivateNote: true,
      keySource: "org",
    });
    const saved = await saveSession("org_live", env, {
      ...created,
      usedPrivateNote: false,
      keySource: null,
    });
    expect(saved.usedPrivateNote).toBe(true);
    expect(saved.keySource).toBe("org");
  });
});
