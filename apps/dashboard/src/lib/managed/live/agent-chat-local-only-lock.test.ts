import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { generateAgentChatPullRequestCopy } from "@/lib/managed/live/agent-chat-pr";
import { sendAgentChatTurnEffect } from "@/lib/managed/live/agent-chat-turn";
import { saveSession } from "@/lib/managed/live/agent-chat-turn/save";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
} from "@/lib/managed/live/agent-session-journal";
import { redactErrorMessage } from "@/lib/managed/error-capture";

const UNIQUE = "uniqDocWordT24aLock_4c21";

async function liveEnv(): Promise<NodeJS.ProcessEnv> {
  const home = await mkdtemp(join(tmpdir(), "clawql-t24a-lock-"));
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
  };
}

describe("T24a local-only thread lock", () => {
  it("marks a thread local-only after it used local-only document text", async () => {
    const env = await liveEnv();
    const created = createAgentChatSession({
      title: "Contract review",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local model",
      modelId: "llama",
    });
    const withDoc = appendAgentChatMessage(
      created,
      "operator",
      `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    const saved = await saveSession("org_live", env, withDoc);
    expect(saved.localOnly).toBe(true);

    const loaded = await Effect.runPromise(
      getAgentChatSessionEffect({ id: saved.id, orgId: "org_live", env })
    );
    expect(loaded?.localOnly).toBe(true);

    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "hand this to Claude",
          sessionId: saved.id,
          providerId: "claude",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
          changeAgent: true,
        })
      )
    ).rejects.toThrow(/local-only document text/);

    const copy = generateAgentChatPullRequestCopy({
      ...saved,
      messages: saved.messages,
    });
    expect(copy.body).not.toContain(UNIQUE);
    expect(redactErrorMessage(`failed ${UNIQUE} source:untrusted-upload`)).not.toContain(UNIQUE);
  });

  it("does not lock a thread when Anthropic is allowed to read uploads", async () => {
    const env = await liveEnv();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(env.CLAWQL_HOME!, "Dashboard"), { recursive: true });
    await writeFile(
      join(env.CLAWQL_HOME!, "Dashboard", "data-policy.json"),
      JSON.stringify({
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      }),
      "utf8"
    );
    const created = createAgentChatSession({
      title: "Allowed upload",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude",
      modelId: "Agent default",
    });
    const withDoc = appendAgentChatMessage(
      created,
      "operator",
      `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    const saved = await saveSession("org_live", env, withDoc);
    expect(saved.localOnly).not.toBe(true);
  });

  it("does not mark a local thread local-only when cloud documents are allowed", async () => {
    const env = await liveEnv();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(env.CLAWQL_HOME!, "Dashboard"), { recursive: true });
    await writeFile(
      join(env.CLAWQL_HOME!, "Dashboard", "data-policy.json"),
      JSON.stringify({
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      }),
      "utf8"
    );
    const created = createAgentChatSession({
      title: "Local allowed upload",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local model",
      modelId: "llama",
    });
    const withDoc = appendAgentChatMessage(
      created,
      "operator",
      `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    const saved = await saveSession("org_live", env, withDoc);
    expect(saved.localOnly).not.toBe(true);
  });

  it("refuses a first cloud send of a new thread that contains upload text", async () => {
    const env = await liveEnv();
    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`,
          providerId: "claude",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(/local-only document text/);
  });

  it("refuses a cloud send after the org switches to local_only", async () => {
    const env = await liveEnv();
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(env.CLAWQL_HOME!, "Dashboard"), { recursive: true });
    await writeFile(
      join(env.CLAWQL_HOME!, "Dashboard", "data-policy.json"),
      JSON.stringify({
        version: 1,
        documents: "cloud_allowed",
        allowedProviders: ["anthropic"],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:00.000Z",
      }),
      "utf8"
    );
    const created = createAgentChatSession({
      title: "Open thread",
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude",
      modelId: "Agent default",
    });
    const withDoc = appendAgentChatMessage(
      created,
      "operator",
      `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    const saved = await saveSession("org_live", env, withDoc);
    expect(saved.localOnly).not.toBe(true);
    await writeFile(
      join(env.CLAWQL_HOME!, "Dashboard", "data-policy.json"),
      JSON.stringify({
        version: 1,
        documents: "local_only",
        allowedProviders: [],
        changedBy: "admin",
        changedAt: "2026-12-24T00:00:01.000Z",
      }),
      "utf8"
    );
    await expect(
      Effect.runPromise(
        sendAgentChatTurnEffect({
          prompt: "continue",
          sessionId: saved.id,
          providerId: "claude",
          modelId: "Agent default",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(/local-only document text/);
  });

  it("sets localOnly on the current journal row instead of an old copy", async () => {
    const env = await liveEnv();
    const created = createAgentChatSession({
      title: "Current row",
      codingAgent: null,
      providerId: "local",
      providerLabel: "Local model",
      modelId: "llama",
    });
    await saveSession("org_live", env, created);
    const current = appendAgentChatMessage(created, "operator", "later message stays");
    await saveSession("org_live", env, current);
    const stale = appendAgentChatMessage(
      created,
      "operator",
      `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    const saved = await saveSession("org_live", env, stale);
    expect(saved.messages.some((message) => message.text === "later message stays")).toBe(true);
    expect(saved.localOnly).toBe(true);
  });
});
