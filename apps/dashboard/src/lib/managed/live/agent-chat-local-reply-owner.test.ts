import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
  recordBrowserLocalFailureEffect,
  recordBrowserLocalReplyEffect,
} from "./agent-chat-turn/browser-local";
import { AgentChatSessionForbiddenError } from "./agent-chat-session-lifecycle";
import {
  appendAgentChatActivity,
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-local-reply-owner-"));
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

async function seedWaitingThread(input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly ownerUserId: string;
  readonly waiting?: boolean;
}): Promise<string> {
  const saved = await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        let next = createAgentChatSession({
          title: "Owner local",
          codingAgent: "Local model",
          providerId: "local",
          providerLabel: "Local model",
          modelId: "qwen4-35b-a3b",
          createdByUserId: input.ownerUserId,
        });
        if (input.waiting !== false) {
          next = appendAgentChatActivity(
            next,
            "status",
            AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
            "The hosted console does not fetch a private tailnet name."
          );
          next = { ...next, status: "working" };
        }
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    })
  );
  return saved.id;
}

describe("record local reply ownership", () => {
  it("lets the owner record a waiting local reply", async () => {
    const env = liveEnv(await tempHome());
    const sessionId = await seedWaitingThread({
      orgId: "org_owner",
      env,
      ownerUserId: "user_owner",
    });
    const saved = await Effect.runPromise(
      recordBrowserLocalReplyEffect({
        orgId: "org_owner",
        sessionId,
        reply: "done",
        actor: "owner@example.test",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(saved.status).toBe("idle");
  });

  it("forbids a second member from recording a reply", async () => {
    const env = liveEnv(await tempHome());
    const sessionId = await seedWaitingThread({
      orgId: "org_owner",
      env,
      ownerUserId: "user_owner",
    });
    const refused = await Effect.runPromiseExit(
      recordBrowserLocalReplyEffect({
        orgId: "org_owner",
        sessionId,
        reply: "forged",
        actor: "other@example.test",
        actorUserId: "user_other",
        env,
      })
    );
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(String(refused.cause)).toMatch(/only change your own Agent Chat threads/);
    }
    const failure = await Effect.runPromiseExit(
      recordBrowserLocalFailureEffect({
        orgId: "org_owner",
        sessionId,
        reason: "forged failure",
        actor: "other@example.test",
        actorUserId: "user_other",
        env,
      })
    );
    expect(failure._tag).toBe("Failure");
  });

  it("refuses a reply when the thread is not waiting for a local reply", async () => {
    const env = liveEnv(await tempHome());
    const sessionId = await seedWaitingThread({
      orgId: "org_owner",
      env,
      ownerUserId: "user_owner",
      waiting: false,
    });
    const refused = await Effect.runPromiseExit(
      recordBrowserLocalReplyEffect({
        orgId: "org_owner",
        sessionId,
        reply: "too early",
        actor: "owner@example.test",
        actorUserId: "user_owner",
        env,
      })
    );
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(String(refused.cause)).toMatch(/not waiting for a local reply/);
    }
  });

  it("exports the forbidden error type used by the 403 path", () => {
    expect(new AgentChatSessionForbiddenError().name).toBe("AgentChatSessionForbiddenError");
  });

  it("records only one reply when two tabs answer the same waiting turn", async () => {
    const env = liveEnv(await tempHome());
    const sessionId = await seedWaitingThread({
      orgId: "org_owner",
      env,
      ownerUserId: "user_owner",
    });
    const results = await Promise.allSettled([
      Effect.runPromise(
        recordBrowserLocalReplyEffect({
          orgId: "org_owner",
          sessionId,
          reply: "first tab",
          actor: "owner@example.test",
          actorUserId: "user_owner",
          env,
        })
      ),
      Effect.runPromise(
        recordBrowserLocalReplyEffect({
          orgId: "org_owner",
          sessionId,
          reply: "second tab",
          actor: "owner@example.test",
          actorUserId: "user_owner",
          env,
        })
      ),
    ]);
    expect(results.filter((row) => row.status === "fulfilled")).toHaveLength(1);
    const saved = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId: "org_owner", env })
    );
    const replies = saved?.messages.filter((message) => message.role === "agent") ?? [];
    expect(replies).toHaveLength(1);
    expect(saved?.status).toBe("idle");
  });
});
