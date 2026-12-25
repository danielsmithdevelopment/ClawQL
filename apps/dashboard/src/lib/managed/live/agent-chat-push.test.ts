import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  agentChatParkDeepLink,
  agentChatTurnCompleteDeepLink,
  buildAgentChatParkPushMessages,
  buildAgentChatTurnCompletePushMessages,
  notifyAgentChatParkedEffect,
  notifyAgentChatTurnCompleteEffect,
} from "./agent-chat-push";
import { registerManagedPushDeviceEffect } from "./devices-push";

describe("Agent Chat park push (E2)", () => {
  it("builds a deep link into the agent-chat thread", () => {
    expect(
      agentChatParkDeepLink({
        apiBase: "https://cloud.ontologiql.com/",
        sessionId: "acs_demo",
      })
    ).toBe("https://cloud.ontologiql.com/app/agent-chat/acs_demo");
  });

  it("builds one Expo message per device token", () => {
    const messages = buildAgentChatParkPushMessages({
      tokens: ["ExponentPushToken[a]", "ExponentPushToken[b]"],
      sessionId: "acs_1",
      permissionId: "perm_1",
      prompt: "Allow network?",
      apiBase: "https://cloud.ontologiql.com",
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.data.type).toBe("agent_chat_approval");
    expect(messages[0]?.data.sessionId).toBe("acs_1");
    expect(messages[0]?.data.url).toContain("/app/agent-chat/acs_1");
    expect(messages[0]?.body).toContain("Allow network");
  });

  it("posts to Expo when devices are registered", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-park-push-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_PUBLIC_APP_ORIGIN: "https://cloud.ontologiql.com",
    };
    await Effect.runPromise(
      registerManagedPushDeviceEffect({
        orgId: "org_live",
        env,
        token: "ExponentPushToken[test-park]",
        platform: "ios",
        label: "Phone",
        userId: "user_1",
      })
    );
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await Effect.runPromise(
      notifyAgentChatParkedEffect({
        orgId: "org_live",
        sessionId: "acs_park",
        permissionId: "perm_park",
        prompt: "Write /etc/hosts?",
        env,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    );
    expect(result.attempted).toBe(1);
    expect(result.skipped).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0]!;
    const body = JSON.parse(String((init as RequestInit).body)) as Array<{
      data: { type: string; url: string };
    }>;
    expect(body[0]?.data.type).toBe("agent_chat_approval");
    expect(body[0]?.data.url).toBe("https://cloud.ontologiql.com/app/agent-chat/acs_park");
  });

  it("skips when push is disabled", async () => {
    const result = await Effect.runPromise(
      notifyAgentChatParkedEffect({
        orgId: "org_live",
        sessionId: "acs_x",
        permissionId: "perm_x",
        prompt: "x",
        env: { CLAWQL_PUSH_DISABLED: "1" },
      })
    );
    expect(result).toEqual({ attempted: 0, skipped: "disabled" });
  });
});

describe("Agent Chat turn-complete push", () => {
  it("builds a deep link and omits prompt secrets from the payload", () => {
    expect(
      agentChatTurnCompleteDeepLink({
        apiBase: "https://cloud.ontologiql.com/",
        sessionId: "acs_done",
      })
    ).toBe("https://cloud.ontologiql.com/app/agent-chat/acs_done");
    const messages = buildAgentChatTurnCompletePushMessages({
      tokens: ["ExponentPushToken[a]"],
      sessionId: "acs_done",
      apiBase: "https://cloud.ontologiql.com",
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.data.type).toBe("agent_chat_turn_complete");
    expect(messages[0]?.data.sessionId).toBe("acs_done");
    expect(messages[0]?.data.url).toBe("https://cloud.ontologiql.com/app/agent-chat/acs_done");
    const serialized = JSON.stringify(messages);
    expect(serialized).not.toMatch(/sk-|api[_-]?key|password|Bearer /i);
    expect(messages[0]?.body).not.toMatch(/prompt/i);
    expect(Object.keys(messages[0]?.data ?? {})).toEqual(["type", "sessionId", "url"]);
  });

  it("posts turn-complete to Expo when devices are registered", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-complete-push-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_PUBLIC_APP_ORIGIN: "https://cloud.ontologiql.com",
    };
    await Effect.runPromise(
      registerManagedPushDeviceEffect({
        orgId: "org_live",
        env,
        token: "ExponentPushToken[test-complete]",
        platform: "ios",
        label: "Phone",
        userId: "user_1",
      })
    );
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await Effect.runPromise(
      notifyAgentChatTurnCompleteEffect({
        orgId: "org_live",
        sessionId: "acs_complete",
        env,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    );
    expect(result.attempted).toBe(1);
    expect(result.skipped).toBeNull();
    const [, init] = fetchImpl.mock.calls[0]!;
    const body = JSON.parse(String((init as RequestInit).body)) as Array<{
      data: { type: string; url: string };
      body: string;
    }>;
    expect(body[0]?.data.type).toBe("agent_chat_turn_complete");
    expect(body[0]?.data.url).toBe("https://cloud.ontologiql.com/app/agent-chat/acs_complete");
    expect(JSON.stringify(body)).not.toMatch(/sk-secret|OPENAI_API_KEY/);
  });

  it("does not throw when Expo push fails", async () => {
    const home = mkdtempSync(join(tmpdir(), "clawql-complete-push-fail-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
    };
    await Effect.runPromise(
      registerManagedPushDeviceEffect({
        orgId: "org_live",
        env,
        token: "ExponentPushToken[test-fail]",
        platform: "android",
        label: "Phone",
        userId: "user_1",
      })
    );
    const fetchImpl = vi.fn(async () => new Response("nope", { status: 500 }));
    const result = await Effect.runPromise(
      notifyAgentChatTurnCompleteEffect({
        orgId: "org_live",
        sessionId: "acs_fail",
        env,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    );
    expect(result.attempted).toBe(1);
    expect(result.skipped).toBeNull();
  });
});
