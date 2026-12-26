/**
 * Thread access privacy wire tests (T15 / T43):
 * - Base rule: owner or org admin only; a second non-admin member is denied on every route.
 * - Private-note rule: threads with `usedPrivateNote` or recorded in
 *   `Dashboard/agent-chat-private-threads.json` open for their owner only; admins are
 *   denied content on every route and see metadata-only rows in session lists.
 */
import { Effect } from "effect";
import { markAgentChatThreadUsedPrivateNoteEffect } from "clawql-memory/visibility/private-thread";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { persistAgentChatCheckpointEffect } from "@/lib/managed/live/agent-chat-checkpoints";
import { createAgentChatGuestLinkEffect } from "@/lib/managed/live/agent-chat-guest-links";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import { resolveDashboardManagedHomeEffect } from "@/lib/managed/org-home";
import {
  applyManagedEnv,
  ensureInternalWireMember,
  makeClawqlHome,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";

const ORG = "org_thread_access_wire";
const OWNER_ID = "user-owner";
const COLLEAGUE_ID = "user-colleague";
const ADMIN_ID = "user-admin";

const OWNER_TOKEN = "tok-owner";
const COLLEAGUE_TOKEN = "tok-colleague";
const ADMIN_TOKEN = "tok-admin";

describe("Agent Chat thread access privacy wire (every route)", () => {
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
    "NODE_ENV",
    "CLAWQL_E2E_HARNESS",
    "CLAWQL_MANAGED_AUTH_MOCK",
    "CLAWQL_DESKTOP_MANAGED_FIXTURE",
    "CLAWQL_DESKTOP_MODE",
    "CLAWQL_MANAGED_ORG_ID",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_AGENT_CHAT_RUNNER_DISABLED",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-thread-access-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040",
        CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
      },
    });
    await provisionInternalWireOrg(ORG);

    stub.users.set(OWNER_TOKEN, {
      id: OWNER_ID,
      email: "owner@example.test",
      app_metadata: { org_id: ORG },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: OWNER_ID,
      email: "owner@example.test",
      orgRole: "member",
    });

    stub.users.set(COLLEAGUE_TOKEN, {
      id: COLLEAGUE_ID,
      email: "colleague@example.test",
      app_metadata: { org_id: ORG },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: COLLEAGUE_ID,
      email: "colleague@example.test",
      orgRole: "member",
    });

    stub.users.set(ADMIN_TOKEN, {
      id: ADMIN_ID,
      email: "admin@example.test",
      app_metadata: { org_id: ORG, role: "Org Admin" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: ADMIN_ID,
      email: "admin@example.test",
      orgRole: "manager",
    });
  });

  afterEach(async () => {
    await stub.close();
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  function chatRequest(
    token: string,
    path = "/api/managed/agent-chat",
    init: RequestInit = {}
  ): Request {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    headers.set("host", "127.0.0.1:3040");
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    return new Request(`http://127.0.0.1:3040${path}`, {
      ...init,
      headers,
    });
  }

  async function seedThread(opts: {
    readonly title: string;
    readonly secretText: string;
    readonly usedPrivateNote?: boolean;
    readonly markPrivateStoreFile?: boolean;
  }): Promise<{
    readonly sessionId: string;
    readonly checkpointId: string;
    readonly linkId: string;
  }> {
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: opts.title,
            codingAgent: null,
            providerId: "local",
            providerLabel: "Local model",
            modelId: "llama",
            createdByUserId: OWNER_ID,
          });
          next = appendAgentChatMessage(next, "operator", opts.secretText);
          next = appendAgentChatMessage(next, "agent", `Reply containing ${opts.secretText}`);
          next = appendAgentChatActivity(next, "status", "Turn note", opts.secretText);
          next = {
            ...next,
            status: "idle",
            usedPrivateNote: opts.usedPrivateNote === true,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    const checkpoint = await Effect.runPromise(
      persistAgentChatCheckpointEffect({
        orgId: ORG,
        sessionId: saved.id,
        messageId: saved.messages[0]?.id ?? null,
        changes: [],
        changesTruncated: false,
        beforeFiles: null,
      })
    );

    // Create a guest link while the thread is still non-private so revoke can also be tested.
    let linkId = "agl_placeholder";
    if (!opts.usedPrivateNote) {
      const created = await Effect.runPromise(
        createAgentChatGuestLinkEffect({
          orgId: ORG,
          sessionId: saved.id,
          actorUserId: OWNER_ID,
          actor: "owner@example.test",
          ttlMs: 60 * 60 * 1000,
        })
      );
      linkId = created.link.linkId;
    }

    if (opts.markPrivateStoreFile) {
      const vault = await Effect.runPromise(
        resolveDashboardManagedHomeEffect({ orgId: ORG, env: process.env })
      );
      await Effect.runPromise(
        markAgentChatThreadUsedPrivateNoteEffect({ vault, sessionId: saved.id })
      );
    }

    return { sessionId: saved.id, checkpointId: checkpoint.id, linkId };
  }

  async function expectDeniedOnEveryRoute(
    token: string,
    target: { readonly sessionId: string; readonly checkpointId: string; readonly linkId: string }
  ): Promise<void> {
    const { GET, POST } = await import("./route");
    const { GET: STREAM_GET } = await import("./stream/route");

    // 1. Read single thread
    const readRes = await GET(
      chatRequest(
        token,
        `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}`
      )
    );
    expect(readRes.status).toBe(403);

    // 2. Send on thread
    const sendRes = await POST(
      chatRequest(token, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          sessionId: target.sessionId,
          prompt: "attempt to read thread",
          providerId: "local",
          modelId: "llama",
        }),
      })
    );
    expect(sendRes.status).toBe(403);

    // 3. Stop turn
    const stopRes = await POST(
      chatRequest(token, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({ action: "stop_turn", sessionId: target.sessionId }),
      })
    );
    expect(stopRes.status).toBe(403);

    // 4. Diff
    const diffRes = await GET(
      chatRequest(
        token,
        `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}&diffScope=turn`
      )
    );
    expect(diffRes.status).toBe(403);

    // 5. Checkpoint read + revert
    const ckptRes = await GET(
      chatRequest(
        token,
        `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}&checkpointRef=${encodeURIComponent(target.checkpointId)}`
      )
    );
    expect(ckptRes.status).toBe(403);

    const { handleRevertTurn } = await import("@/lib/managed/agent-chat-actions/sessions");
    const { requireManagedOrgSession } = await import("@/lib/api-auth");
    const revertReq = chatRequest(token, "/api/managed/agent-chat", {
      method: "POST",
      body: JSON.stringify({
        action: "revert_turn",
        sessionId: target.sessionId,
        checkpointRef: target.checkpointId,
      }),
    });
    const revertAuth = await requireManagedOrgSession(revertReq);
    expect(revertAuth.ok).toBe(true);
    if (revertAuth.ok) {
      const revertRes = await handleRevertTurn({
        req: revertReq,
        auth: revertAuth,
        body: {
          action: "revert_turn",
          sessionId: target.sessionId,
          checkpointRef: target.checkpointId,
        },
      });
      expect(revertRes.status).toBe(403);
    }

    // 6. Guest links (list, create, revoke)
    const guestListRes = await GET(
      chatRequest(
        token,
        `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}&guestLinks=1`
      )
    );
    expect(guestListRes.status).toBe(403);

    const guestCreateRes = await POST(
      chatRequest(token, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "create_guest_link",
          sessionId: target.sessionId,
          ttlHours: 1,
        }),
      })
    );
    expect(guestCreateRes.status).toBe(403);

    const guestRevokeRes = await POST(
      chatRequest(token, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "revoke_guest_link",
          sessionId: target.sessionId,
          linkId: target.linkId,
        }),
      })
    );
    expect(guestRevokeRes.status).toBe(403);

    // 7. Stream
    const streamRes = await STREAM_GET(
      chatRequest(
        token,
        `/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(target.sessionId)}`
      )
    );
    expect(streamRes.status).toBe(403);
  }

  it("denies a second non-admin member on every route for a non-private thread while allowing owner and org admin", async () => {
    const target = await seedThread({
      title: "Team planning",
      secretText: "TEAM_PLAN_TOKEN_101",
    });
    const { GET, POST } = await import("./route");
    const { GET: STREAM_GET } = await import("./stream/route");

    // Second non-admin member is denied on every route and does not see the thread in the list.
    await expectDeniedOnEveryRoute(COLLEAGUE_TOKEN, target);
    const colleagueList = await GET(chatRequest(COLLEAGUE_TOKEN));
    expect(colleagueList.status).toBe(200);
    const colleagueListBody = (await colleagueList.json()) as { sessions?: { id: string }[] };
    expect(colleagueListBody.sessions?.some((s) => s.id === target.sessionId)).toBe(false);

    // Owner and org admin can read, list, diff, read checkpoint, manage guest links, stop, and stream.
    for (const token of [OWNER_TOKEN, ADMIN_TOKEN]) {
      const readRes = await GET(
        chatRequest(
          token,
          `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}`
        )
      );
      expect(readRes.status).toBe(200);
      expect(await readRes.text()).toContain("TEAM_PLAN_TOKEN_101");

      const listRes = await GET(chatRequest(token));
      expect(listRes.status).toBe(200);
      expect(await listRes.text()).toContain("TEAM_PLAN_TOKEN_101");

      const diffRes = await GET(
        chatRequest(
          token,
          `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}&diffScope=turn`
        )
      );
      expect(diffRes.status).toBe(200);

      const ckptRes = await GET(
        chatRequest(
          token,
          `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}&checkpointRef=${encodeURIComponent(target.checkpointId)}`
        )
      );
      expect(ckptRes.status).toBe(200);

      const guestListRes = await GET(
        chatRequest(
          token,
          `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}&guestLinks=1`
        )
      );
      expect(guestListRes.status).toBe(200);

      const stopRes = await POST(
        chatRequest(token, "/api/managed/agent-chat", {
          method: "POST",
          body: JSON.stringify({ action: "stop_turn", sessionId: target.sessionId }),
        })
      );
      expect(stopRes.status).toBe(200);

      const controller = new AbortController();
      const streamRes = await STREAM_GET(
        chatRequest(
          token,
          `/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(target.sessionId)}`,
          { signal: controller.signal }
        )
      );
      expect(streamRes.status).toBe(200);
      controller.abort();
      await streamRes.body?.cancel().catch(() => undefined);
    }

    // Admin can create and revoke guest links on a non-private thread.
    const adminGuestCreate = await POST(
      chatRequest(ADMIN_TOKEN, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "create_guest_link",
          sessionId: target.sessionId,
          ttlHours: 1,
        }),
      })
    );
    expect(adminGuestCreate.status).toBe(200);
    const createdBody = (await adminGuestCreate.json()) as { link?: { linkId?: string } };
    expect(createdBody.link?.linkId).toBeTruthy();

    const adminGuestRevoke = await POST(
      chatRequest(ADMIN_TOKEN, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "revoke_guest_link",
          sessionId: target.sessionId,
          linkId: createdBody.link!.linkId,
        }),
      })
    );
    expect(adminGuestRevoke.status).toBe(200);
  });

  it("denies BOTH a second member AND an org admin on every route when usedPrivateNote is true, and redacts content in admin lists", async () => {
    const target = await seedThread({
      title: "Private salary notes",
      secretText: "PRIVATE_JOURNAL_SECRET_202",
      usedPrivateNote: true,
    });
    const { GET } = await import("./route");
    const { GET: STREAM_GET } = await import("./stream/route");

    await expectDeniedOnEveryRoute(COLLEAGUE_TOKEN, target);
    await expectDeniedOnEveryRoute(ADMIN_TOKEN, target);

    // Colleague does not see the thread in list at all.
    const colleagueList = await GET(chatRequest(COLLEAGUE_TOKEN));
    const colleagueBody = (await colleagueList.json()) as { sessions?: { id: string }[] };
    expect(colleagueBody.sessions?.some((s) => s.id === target.sessionId)).toBe(false);

    // Admin sees that the thread exists (metadata/owner) in list, NEVER its content (T43).
    const adminList = await GET(chatRequest(ADMIN_TOKEN));
    expect(adminList.status).toBe(200);
    const adminRaw = await adminList.text();
    expect(adminRaw).not.toContain("PRIVATE_JOURNAL_SECRET_202");
    const adminBody = JSON.parse(adminRaw) as {
      sessions?: Array<{
        id: string;
        title: string;
        createdByUserId: string | null;
        usedPrivateNote?: boolean;
        messages: unknown[];
        activity: unknown[];
      }>;
    };
    const row = adminBody.sessions?.find((s) => s.id === target.sessionId);
    expect(row).toBeDefined();
    expect(row?.title).toBe("Private salary notes");
    expect(row?.createdByUserId).toBe(OWNER_ID);
    expect(row?.usedPrivateNote).toBe(true);
    expect(row?.messages).toEqual([]);
    expect(row?.activity).toEqual([]);

    // Owner still has full access to read and stream their own private thread.
    const ownerRead = await GET(
      chatRequest(
        OWNER_TOKEN,
        `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}`
      )
    );
    expect(ownerRead.status).toBe(200);
    expect(await ownerRead.text()).toContain("PRIVATE_JOURNAL_SECRET_202");

    const controller = new AbortController();
    const ownerStream = await STREAM_GET(
      chatRequest(
        OWNER_TOKEN,
        `/api/managed/agent-chat/stream?sessionId=${encodeURIComponent(target.sessionId)}`,
        { signal: controller.signal }
      )
    );
    expect(ownerStream.status).toBe(200);
    controller.abort();
    await ownerStream.body?.cancel().catch(() => undefined);
  });

  it("denies org admin on every route when only Dashboard/agent-chat-private-threads.json marks the thread", async () => {
    const target = await seedThread({
      title: "Private via marker file",
      secretText: "PRIVATE_FILE_MARKER_SECRET_303",
      usedPrivateNote: false,
      markPrivateStoreFile: true,
    });
    const { GET } = await import("./route");

    await expectDeniedOnEveryRoute(COLLEAGUE_TOKEN, target);
    await expectDeniedOnEveryRoute(ADMIN_TOKEN, target);

    // Admin list shows metadata only, with no secret content.
    const adminList = await GET(chatRequest(ADMIN_TOKEN));
    expect(adminList.status).toBe(200);
    const adminRaw = await adminList.text();
    expect(adminRaw).not.toContain("PRIVATE_FILE_MARKER_SECRET_303");
    const adminBody = JSON.parse(adminRaw) as {
      sessions?: Array<{
        id: string;
        messages: unknown[];
        activity: unknown[];
        usedPrivateNote?: boolean;
      }>;
    };
    const row = adminBody.sessions?.find((s) => s.id === target.sessionId);
    expect(row?.usedPrivateNote).toBe(true);
    expect(row?.messages).toEqual([]);
    expect(row?.activity).toEqual([]);

    // Owner still reads full content.
    const ownerRead = await GET(
      chatRequest(
        OWNER_TOKEN,
        `/api/managed/agent-chat?sessionId=${encodeURIComponent(target.sessionId)}`
      )
    );
    expect(ownerRead.status).toBe(200);
    expect(await ownerRead.text()).toContain("PRIVATE_FILE_MARKER_SECRET_303");
  });
});
