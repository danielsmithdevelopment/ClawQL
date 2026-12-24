/**
 * Launch gap S1 — rename / archive / delete / fork session wire.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import {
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

const ORG = "org_agent_chat_s1";

describe("Agent Chat session lifecycle wire (S1)", () => {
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
    home = await makeClawqlHome("clawql-agent-chat-s1-");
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
      id: "user-s1",
      email: "ops@example.com",
      app_metadata: { role: "Approver", org_id: ORG, org_name: "S1" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-s1",
      email: "ops@example.com",
    });
  }

  function agentChatRequest(
    token: string,
    init: RequestInit & { readonly path?: string } = {}
  ): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("content-type", "application/json");
    headers.set("host", "127.0.0.1:3040");
    const { path, ...rest } = init;
    return new Request(`http://127.0.0.1:3040${path ?? "/api/managed/agent-chat"}`, {
      ...rest,
      headers,
    });
  }

  async function seedSession(
    title = "Lifecycle seed",
    repository: Parameters<typeof createAgentChatSession>[0]["repository"] = null
  ): Promise<string> {
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          const next = createAgentChatSession({
            title,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            repository,
            createdByUserId: "user-s1",
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    return saved.id;
  }

  it("renames a session and returns the updated title", async () => {
    const token = "tok-s1-rename";
    await register(token);
    const sessionId = await seedSession("Before");
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "rename_session",
          sessionId,
          title: "After rename",
        }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session?: { title?: string } };
    expect(body.session?.title).toBe("After rename");
  });

  it("archives and soft-deletes; list excludes deleted and archived by default", async () => {
    const token = "tok-s1-list";
    await register(token);
    const activeId = await seedSession("Active");
    const archiveId = await seedSession("To archive");
    const deleteId = await seedSession("To delete");
    const { GET, POST } = await import("./route");

    const archiveRes = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "archive_session", sessionId: archiveId }),
      })
    );
    expect(archiveRes.status).toBe(200);

    const deleteRes = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "delete_session", sessionId: deleteId }),
      })
    );
    expect(deleteRes.status).toBe(200);

    const listed = await GET(agentChatRequest(token, { method: "GET" }));
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { sessions?: { id: string }[] };
    expect(listBody.sessions?.map((s) => s.id)).toEqual([activeId]);

    const withArchived = await GET(
      agentChatRequest(token, {
        method: "GET",
        path: "/api/managed/agent-chat?includeArchived=1",
      })
    );
    expect(withArchived.status).toBe(200);
    const archivedBody = (await withArchived.json()) as { sessions?: { id: string }[] };
    expect(archivedBody.sessions?.map((s) => s.id).sort()).toEqual([activeId, archiveId].sort());

    const deletedGet = await GET(
      agentChatRequest(token, {
        method: "GET",
        path: `/api/managed/agent-chat?sessionId=${encodeURIComponent(deleteId)}`,
      })
    );
    expect(deletedGet.status).toBe(404);
  });

  it("starts a child thread from the parent", async () => {
    const token = "tok-s1-delegate";
    await register(token);
    const sessionId = await seedSession("Parent", {
      owner: "acme",
      name: "widgets",
      fullName: "acme/widgets",
      ref: "main",
      cloneUrl: "https://github.com/acme/widgets.git",
      headSha: null,
      provisionedAt: null,
      repositoryId: "repo_abc123",
      materialization: null,
      baseHeadSha: null,
    });
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "delegate_session", sessionId }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session?: {
        id?: string;
        title?: string;
        status?: string;
        parentSessionId?: string | null;
        permissionPolicy?: string;
      };
    };
    expect(body.session?.id).toBeTruthy();
    expect(body.session?.id).not.toBe(sessionId);
    expect(body.session?.title).toBe("Parent (child)");
    expect(body.session?.status).toBe("idle");
    expect(body.session?.parentSessionId).toBe(sessionId);
    expect(body.session?.permissionPolicy).toBe("approval-required");
  });

  it("forks a session into a new idle thread", async () => {
    const token = "tok-s1-fork";
    await register(token);
    const sessionId = await seedSession("Fork me");
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "fork_session", sessionId }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session?: { id?: string; title?: string; status?: string };
    };
    expect(body.session?.id).toBeTruthy();
    expect(body.session?.id).not.toBe(sessionId);
    expect(body.session?.title).toBe("Fork me (copy)");
    expect(body.session?.status).toBe("idle");
  });

  it("refuses a member mutating another member's thread (ACS-01)", async () => {
    const ownerToken = "tok-s1-owner";
    const otherToken = "tok-s1-other";
    stub.users.set(ownerToken, {
      id: "user-owner",
      email: "owner@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "S1" },
      user_metadata: {},
    });
    stub.users.set(otherToken, {
      id: "user-other",
      email: "other@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "S1" },
      user_metadata: {},
    });
    await ensureInternalWireMember({ orgId: ORG, userId: "user-owner", email: "owner@example.com" });
    await ensureInternalWireMember({ orgId: ORG, userId: "user-other", email: "other@example.com" });
    const sessionId = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          const next = createAgentChatSession({
            title: "Owned",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: "user-owner",
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    ).then((row) => row.id);
    const { POST } = await import("./route");
    for (const action of [
      "rename_session",
      "archive_session",
      "delete_session",
      "fork_session",
      "delegate_session",
    ]) {
      const res = await POST(
        agentChatRequest(otherToken, {
          method: "POST",
          body: JSON.stringify({
            action,
            sessionId,
            title: action === "rename_session" ? "Hijack" : undefined,
          }),
        })
      );
      expect(res.status, action).toBe(403);
    }
  });

  it("refuses a non-admin set_repository_mcp", async () => {
    const token = "tok-s1-member-mcp";
    stub.users.set(token, {
      id: "user-member",
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "S1" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-member",
      email: "member@example.com",
    });
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "set_repository_mcp",
          repositoryId: "repo_aaaaaaaaaaaa",
          mcpServers: [{ name: "acme-tools", url: "https://mcp.example.test/mcp" }],
        }),
      })
    );
    expect(res.status).toBe(403);
  });

  it("refuses a non-admin add_repository (ACR-12)", async () => {
    const token = "tok-s1-member-repo";
    stub.users.set(token, {
      id: "user-member",
      email: "member@example.com",
      app_metadata: { role: "Member", org_id: ORG, org_name: "S1" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: "user-member",
      email: "member@example.com",
    });
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "add_repository", fullName: "acme/widgets" }),
      })
    );
    expect(res.status).toBe(403);
  });

  it("refuses rename without a title", async () => {
    const token = "tok-s1-bad-title";
    await register(token);
    const sessionId = await seedSession("Needs title");
    const { POST } = await import("./route");
    const res = await POST(
      agentChatRequest(token, {
        method: "POST",
        body: JSON.stringify({ action: "rename_session", sessionId, title: "   " }),
      })
    );
    expect(res.status).toBe(400);
  });
});
