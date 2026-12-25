import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import { AGENT_CHAT_WAITING_FOR_LOCAL_REPLY } from "@/lib/managed/live/agent-chat-turn/browser-local";
import {
  appendAgentChatActivity,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  mintAccessTokenJwt,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_agent_chat_local_reply";

describe("record_local_reply owner wire", () => {
  let stub: SupabaseStub;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_ORG_ID",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    const home = await makeClawqlHome("clawql-local-reply-wire-");
    applyManagedEnv({ home, stub });
    process.env.CLAWQL_MANAGED_ORG_ID = ORG;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    await provisionInternalWireOrg(ORG);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function register(token: string, input: { userId: string; role: string }): Promise<void> {
    stub.users.set(token, {
      id: input.userId,
      email: `${input.userId}@example.com`,
      app_metadata: { role: input.role, org_id: ORG, org_name: "Local Reply Org" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: input.userId,
      email: `${input.userId}@example.com`,
    });
  }

  function memberRequest(token: string, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    return new Request("http://127.0.0.1:3040/api/managed/agent-chat", {
      ...init,
      headers,
    });
  }

  async function seedWaitingSession(ownerUserId: string): Promise<string> {
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Waiting local",
            codingAgent: "Local model",
            providerId: "local",
            providerLabel: "Local model",
            modelId: "qwen4-35b-a3b",
            createdByUserId: ownerUserId,
          });
          next = appendAgentChatActivity(
            next,
            "status",
            AGENT_CHAT_WAITING_FOR_LOCAL_REPLY,
            "waiting"
          );
          next = { ...next, status: "working" };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    return saved.id;
  }

  it("returns 403 when a second member records a reply", async () => {
    const ownerToken = mintAccessTokenJwt({
      sub: "user-owner",
      auth_time: Math.floor(Date.now() / 1000),
    });
    const otherToken = mintAccessTokenJwt({
      sub: "user-other",
      auth_time: Math.floor(Date.now() / 1000),
    });
    await register(ownerToken, { userId: "user-owner", role: "Member" });
    await register(otherToken, { userId: "user-other", role: "Member" });
    const sessionId = await seedWaitingSession("user-owner");
    const { POST } = await import("./route");
    const res = await POST(
      memberRequest(otherToken, {
        method: "POST",
        body: JSON.stringify({
          action: "record_local_reply",
          sessionId,
          reply: "forged reply",
        }),
      })
    );
    expect(res.status).toBe(403);
  });
});
