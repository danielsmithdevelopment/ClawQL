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
});
