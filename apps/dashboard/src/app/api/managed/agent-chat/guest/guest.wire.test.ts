/**
 * P11 — guest links: read-only HTTP view, expiry/revoke fail closed, writes refused.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  makeClawqlHome,
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_agent_chat_guest";

describe("Agent Chat guest link wire (P11)", () => {
  let stub: SupabaseStub;
  let home: string;
  const prevEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "CLAWQL_HOME",
    "CLAWQL_OBSIDIAN_VAULT_PATH",
    "CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_PENDING_STORE",
    "CLAWQL_WORM_ENABLED",
    "CLAWQL_WORM_LOCAL",
    "CLAWQL_WORM_REMOTE",
    "CLAWQL_WORM_RECONCILE_MS",
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-agent-chat-guest-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
      },
    });
    await provisionInternalWireOrg(ORG);
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  async function register(token: string): Promise<void> {
    stub.users.set(token, {
      id: "user-guest",
      email: "ops@example.com",
      app_metadata: { role: "Approver", org_id: ORG, org_name: "Guest" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-guest",
      email: "ops@example.com",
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

  async function seedSession(): Promise<string> {
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Guest wire seed",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: "user-guest",
          });
          next = appendAgentChatMessage(next, "operator", "review this change");
          next = appendAgentChatMessage(next, "agent", "ready for a decision");
          next = appendAgentChatActivity(next, "status", "Parked write", "waiting", {
            policyDecision: { outcome: "parked", ruleId: "agent-chat.acp.permission.park" },
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    return saved.id;
  }

  it("creates a link, serves a read-only view, and refuses writes", async () => {
    const token = "tok-guest-read";
    await register(token);
    const sessionId = await seedSession();
    const { POST } = await import("../route");
    const created = await POST(
      memberRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "create_guest_link",
          sessionId,
          ttlHours: 24,
        }),
      })
    );
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as {
      token?: string;
      link?: { linkId?: string };
    };
    expect(createdBody.token).toBeTruthy();

    const { GET, POST: guestPost } = await import("./route");
    const viewRes = await GET(
      new Request(
        `http://127.0.0.1:3040/api/managed/agent-chat/guest?org=${ORG}&token=${createdBody.token}`,
        { headers: { host: "127.0.0.1:3040" } }
      )
    );
    expect(viewRes.status).toBe(200);
    const viewBody = (await viewRes.json()) as {
      view?: { readOnly?: boolean; messages?: { text: string }[]; decisions?: unknown[] };
    };
    expect(viewBody.view?.readOnly).toBe(true);
    expect(viewBody.view?.messages?.map((row) => row.text)).toEqual([
      "review this change",
      "ready for a decision",
    ]);
    expect((viewBody.view?.decisions ?? []).length).toBeGreaterThan(0);
    expect(JSON.stringify(viewBody)).not.toContain(createdBody.token);

    const writeRes = await guestPost(
      new Request("http://127.0.0.1:3040/api/managed/agent-chat/guest", {
        method: "POST",
        headers: { host: "127.0.0.1:3040", "content-type": "application/json" },
        body: JSON.stringify({
          action: "decide_permission",
          decision: "allow-once",
          token: createdBody.token,
        }),
      })
    );
    expect(writeRes.status).toBe(403);
    const writeBody = (await writeRes.json()) as { error?: string };
    expect(writeBody.error).toBe("Guest links are read-only");
  }, 15000);

  it("fails closed after revoke", async () => {
    const token = "tok-guest-revoke";
    await register(token);
    const sessionId = await seedSession();
    const { POST } = await import("../route");
    const created = await POST(
      memberRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "create_guest_link", sessionId, ttlHours: 24 }),
      })
    );
    const createdBody = (await created.json()) as {
      token?: string;
      link?: { linkId?: string };
    };
    const revoked = await POST(
      memberRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "revoke_guest_link",
          sessionId,
          linkId: createdBody.link?.linkId,
        }),
      })
    );
    expect(revoked.status).toBe(200);

    const { GET } = await import("./route");
    const viewRes = await GET(
      new Request(
        `http://127.0.0.1:3040/api/managed/agent-chat/guest?org=${ORG}&token=${createdBody.token}`,
        { headers: { host: "127.0.0.1:3040" } }
      )
    );
    expect(viewRes.status).toBe(404);
  }, 15000);
});
