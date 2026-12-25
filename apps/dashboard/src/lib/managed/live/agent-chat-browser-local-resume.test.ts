import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  claimBrowserLocalCompleteEffect,
  peekBrowserLocalCompleteEffect,
  rememberBrowserLocalCompleteEffect,
} from "./agent-chat-browser-local";
import {
  AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
  recordBrowserLocalReplyEffect,
} from "./agent-chat-turn/browser-local";
import {
  appendAgentChatActivity,
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-browser-local-resume-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
  };
}

describe("browser local handoff resume", () => {
  it("reloads a waiting thread, keeps the handoff, and records one reply", async () => {
    const env = liveEnv(await tempHome());
    const orgId = "org_resume";
    const session = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Resume local",
            codingAgent: "Local model",
            providerId: "local",
            providerLabel: "Local model",
            modelId: "qwen4-35b-a3b",
            createdByUserId: "user_owner",
          });
          next = appendAgentChatActivity(
            next,
            "status",
            AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
            "The hosted console does not fetch a private tailnet name."
          );
          next = { ...next, status: "working" };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    await Effect.runPromise(
      rememberBrowserLocalCompleteEffect({
        orgId,
        sessionId: session.id,
        ownerUserId: "user_owner",
        handoff: {
          url: "https://gpu-box.tailnet.ts.net",
          model: "qwen4-35b-a3b",
          messages: [{ role: "user", content: "hi" }],
        },
        env,
      })
    );

    const afterReload = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId,
        sessionId: session.id,
        actorUserId: "user_owner",
        env,
      })
    );
    expect(afterReload?.url).toBe("https://gpu-box.tailnet.ts.net");

    const claimed = await Effect.runPromise(
      claimBrowserLocalCompleteEffect({
        orgId,
        sessionId: session.id,
        actorUserId: "user_owner",
        claimId: "tab-reload",
        env,
      })
    );
    expect(claimed?.model).toBe("qwen4-35b-a3b");

    const otherTab = await Effect.runPromise(
      claimBrowserLocalCompleteEffect({
        orgId,
        sessionId: session.id,
        actorUserId: "user_owner",
        claimId: "tab-other",
        env,
      })
    );
    expect(otherTab).toBeNull();

    const saved = await Effect.runPromise(
      recordBrowserLocalReplyEffect({
        orgId,
        sessionId: session.id,
        reply: "pong from local model",
        actor: "owner@example.test",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(saved.status).toBe("idle");
    expect(
      saved.messages.filter(
        (message) => message.role === "agent" && message.text === "pong from local model"
      )
    ).toHaveLength(1);

    const afterRecord = await Effect.runPromise(
      peekBrowserLocalCompleteEffect({
        orgId,
        sessionId: session.id,
        actorUserId: "user_owner",
        env,
      })
    );
    expect(afterRecord).toBeNull();

    const second = await Effect.runPromiseExit(
      recordBrowserLocalReplyEffect({
        orgId,
        sessionId: session.id,
        reply: "second answer",
        actor: "owner@example.test",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(second._tag).toBe("Failure");
    const journal = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId, env })
    );
    expect(journal?.messages.filter((message) => message.role === "agent")).toHaveLength(1);
  });
});
