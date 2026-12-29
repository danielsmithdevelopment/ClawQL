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
    "CLAWQL_MEMORY_DB",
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
        CLAWQL_MEMORY_DB: "0",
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
      orgRole: "billing_admin",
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

    // 8. Memory toggle + Save to memory
    const memToggleRes = await POST(
      chatRequest(token, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "set_memory_enabled",
          sessionId: target.sessionId,
          memoryEnabled: false,
        }),
      })
    );
    expect(memToggleRes.status).toBe(403);

    const saveMemRes = await POST(
      chatRequest(token, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "save_to_memory",
          sessionId: target.sessionId,
          title: "Unauthorized save",
          content: "Should be denied",
        }),
      })
    );
    expect(saveMemRes.status).toBe(403);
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

    // Owner can toggle memory and save an edited answer to memory via HTTP POST actions.
    const ownerMemOff = await POST(
      chatRequest(OWNER_TOKEN, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "set_memory_enabled",
          sessionId: target.sessionId,
          memoryEnabled: false,
        }),
      })
    );
    expect(ownerMemOff.status).toBe(200);
    const ownerMemBody = (await ownerMemOff.json()) as { session?: { memoryEnabled?: boolean } };
    expect(ownerMemBody.session?.memoryEnabled).toBe(false);

    const ownerSaveMem = await POST(
      chatRequest(OWNER_TOKEN, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "save_to_memory",
          sessionId: target.sessionId,
          title: "Saved wire summary",
          content: "Owner edited note body",
        }),
      })
    );
    expect(ownerSaveMem.status).toBe(200);
    const savedMemBody = (await ownerSaveMem.json()) as {
      ok?: boolean;
      visibility?: string;
      path?: string;
    };
    expect(savedMemBody.ok).toBe(true);
    expect(savedMemBody.visibility).toBe("private");
    expect(savedMemBody.path).toMatch(/^Memory\//);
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

    // Admin sees that the thread exists (allowlist metadata only) in list, NEVER its title or content (T43).
    const adminList = await GET(chatRequest(ADMIN_TOKEN));
    expect(adminList.status).toBe(200);
    const adminRaw = await adminList.text();
    expect(adminRaw).not.toContain("PRIVATE_JOURNAL_SECRET_202");
    expect(adminRaw).not.toContain("Private salary notes");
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
    expect(row?.title).toBe("Private thread");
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

  it("enforces shared thread access in /api/managed/sessions and /api/managed/review for member, approver, and admin with and without private notes", async () => {
    const APPROVER_TOKEN = "tok-approver";
    const APPROVER_ID = "user-approver";
    stub.users.set(APPROVER_TOKEN, {
      id: APPROVER_ID,
      email: "approver@example.test",
      app_metadata: { org_id: ORG, role: "Approver" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: APPROVER_ID,
      email: "approver@example.test",
      orgRole: "member",
    });

    const nonPrivate = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Team deploy title",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: OWNER_ID,
          });
          next = {
            ...next,
            status: "waiting_approval",
            pendingPermission: {
              id: "perm_non_private_1",
              prompt: "Run deploy command NON_PRIVATE_PROMPT_401",
              createdAt: new Date().toISOString(),
              argumentDigest: "dig_1",
              wormEntryId: null,
              argumentsJson: null,
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    const privateSession = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Owner confidential medical title",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: OWNER_ID,
          });
          next = {
            ...next,
            status: "waiting_approval",
            usedPrivateNote: true,
            pendingPermission: {
              id: "perm_private_2",
              prompt: "Send email PRIVATE_PROMPT_502",
              createdAt: new Date().toISOString(),
              argumentDigest: "dig_2",
              wormEntryId: null,
              argumentsJson: null,
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );

    const { GET: SESSIONS_GET } = await import("../sessions/route");
    const { GET: REVIEW_GET } = await import("../review/route");

    // 1. /api/managed/sessions
    const ownerSessionsRaw = await (
      await SESSIONS_GET(chatRequest(OWNER_TOKEN, "/api/managed/sessions"))
    ).text();
    expect(ownerSessionsRaw).toContain("Team deploy title");
    expect(ownerSessionsRaw).toContain("Owner confidential medical title");

    const colleagueSessionsRaw = await (
      await SESSIONS_GET(chatRequest(COLLEAGUE_TOKEN, "/api/managed/sessions"))
    ).text();
    expect(colleagueSessionsRaw).not.toContain("Team deploy title");
    expect(colleagueSessionsRaw).not.toContain("Owner confidential medical title");
    expect(colleagueSessionsRaw).not.toContain(nonPrivate.id);
    expect(colleagueSessionsRaw).not.toContain(privateSession.id);

    const adminSessionsRes = await SESSIONS_GET(chatRequest(ADMIN_TOKEN, "/api/managed/sessions"));
    expect(adminSessionsRes.status).toBe(200);
    const adminSessionsRaw = await adminSessionsRes.text();
    expect(adminSessionsRaw).toContain("Team deploy title");
    expect(adminSessionsRaw).not.toContain("Owner confidential medical title");
    const adminSessions = JSON.parse(adminSessionsRaw) as {
      sessions: Array<{ id: string; name: string }>;
    };
    const redactedAdminRow = adminSessions.sessions.find((s) => s.id === privateSession.id);
    expect(redactedAdminRow?.name).toBe("Private thread");

    // 2. /api/managed/review
    const ownerReviewRaw = await (
      await REVIEW_GET(chatRequest(OWNER_TOKEN, "/api/managed/review"))
    ).text();
    expect(ownerReviewRaw).toContain("NON_PRIVATE_PROMPT_401");
    expect(ownerReviewRaw).toContain("PRIVATE_PROMPT_502");

    const colleagueReviewRaw = await (
      await REVIEW_GET(chatRequest(COLLEAGUE_TOKEN, "/api/managed/review"))
    ).text();
    expect(colleagueReviewRaw).not.toContain("NON_PRIVATE_PROMPT_401");
    expect(colleagueReviewRaw).not.toContain("Team deploy title");
    expect(colleagueReviewRaw).not.toContain("PRIVATE_PROMPT_502");
    expect(colleagueReviewRaw).not.toContain("Owner confidential medical title");

    // Non-admin approver cannot open another member's thread, so Review excludes
    // BOTH the non-private and private permissions (nobody approves what they cannot read).
    const approverReviewRaw = await (
      await REVIEW_GET(chatRequest(APPROVER_TOKEN, "/api/managed/review"))
    ).text();
    expect(approverReviewRaw).not.toContain("perm_non_private_1");
    expect(approverReviewRaw).not.toContain("NON_PRIVATE_PROMPT_401");
    expect(approverReviewRaw).not.toContain("Team deploy title");
    expect(approverReviewRaw).not.toContain("perm_private_2");
    expect(approverReviewRaw).not.toContain("PRIVATE_PROMPT_502");
    expect(approverReviewRaw).not.toContain("Owner confidential medical title");

    // Admin sees non-private approval details (may open thread), but NEVER sees
    // private thread's pending.prompt or title.
    const adminReviewRaw = await (
      await REVIEW_GET(chatRequest(ADMIN_TOKEN, "/api/managed/review"))
    ).text();
    expect(adminReviewRaw).toContain("NON_PRIVATE_PROMPT_401");
    expect(adminReviewRaw).toContain("Team deploy title");
    expect(adminReviewRaw).not.toContain("PRIVATE_PROMPT_502");
    expect(adminReviewRaw).not.toContain("Owner confidential medical title");
    expect(adminReviewRaw).not.toContain("perm_private_2");
  });

  it("allows permission decisions only for callers who can open the thread (owner, non-admin approver, and org admin across private and non-private threads)", async () => {
    const OWNER_APPROVER_TOKEN = "tok-owner-approver";
    stub.users.set(OWNER_APPROVER_TOKEN, {
      id: OWNER_ID,
      email: "owner@example.test",
      app_metadata: { org_id: ORG, role: "Approver" },
      user_metadata: {},
    });

    const APPROVER_TOKEN = "tok-approver-2";
    const APPROVER_ID = "user-approver-2";
    stub.users.set(APPROVER_TOKEN, {
      id: APPROVER_ID,
      email: "approver2@example.test",
      app_metadata: { org_id: ORG, role: "Approver" },
      user_metadata: {},
    });
    await ensureInternalWireMember({
      orgId: ORG,
      userId: APPROVER_ID,
      email: "approver2@example.test",
      orgRole: "member",
    });

    async function seedParkedThread(opts: {
      readonly permissionId: string;
      readonly title: string;
      readonly prompt: string;
      readonly usedPrivateNote?: boolean;
      readonly markPrivateStoreFile?: boolean;
    }): Promise<string> {
      const saved = await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId: ORG,
          mutate: (sessions) => {
            let next = createAgentChatSession({
              title: opts.title,
              codingAgent: "Cursor",
              providerId: "cursor",
              providerLabel: "Cursor",
              modelId: "Agent default",
              createdByUserId: OWNER_ID,
            });
            next = {
              ...next,
              status: "waiting_approval",
              usedPrivateNote: opts.usedPrivateNote === true,
              pendingPermission: {
                id: opts.permissionId,
                prompt: opts.prompt,
                createdAt: new Date().toISOString(),
                argumentDigest: `dig_${opts.permissionId}`,
                wormEntryId: null,
                argumentsJson: null,
                decision: null,
                decidedBy: null,
                decidedAt: null,
              },
            };
            return { sessions: replaceAgentChatSession(sessions, next), result: next };
          },
        })
      );
      if (opts.markPrivateStoreFile) {
        const vault = await Effect.runPromise(
          resolveDashboardManagedHomeEffect({ orgId: ORG, env: process.env })
        );
        await Effect.runPromise(
          markAgentChatThreadUsedPrivateNoteEffect({ vault, sessionId: saved.id })
        );
      }
      return saved.id;
    }

    await seedParkedThread({
      permissionId: "perm_decide_non_priv_admin",
      title: "Team change for admin",
      prompt: "Run safe linter TEAM_NON_PRIV_601",
    });
    await seedParkedThread({
      permissionId: "perm_decide_non_priv_owner",
      title: "Team change for owner",
      prompt: "Run safe formatter TEAM_NON_PRIV_602",
    });
    await seedParkedThread({
      permissionId: "perm_decide_priv_flag",
      title: "Private flag thread",
      prompt: "Read private note PRIV_FLAG_603",
      usedPrivateNote: true,
    });
    await seedParkedThread({
      permissionId: "perm_decide_priv_file",
      title: "Private marker-file thread",
      prompt: "Read private file PRIV_FILE_604",
      markPrivateStoreFile: true,
    });

    const { POST } = await import("./route");
    const { GET: REVIEW_GET } = await import("../review/route");

    // 1. Non-admin member with Approver role sees NONE of another member's parked permissions
    //    on Review and gets 403 on approve_challenge and decide_permission for every one.
    const approverReview = await (
      await REVIEW_GET(chatRequest(APPROVER_TOKEN, "/api/managed/review"))
    ).text();
    for (const permId of [
      "perm_decide_non_priv_admin",
      "perm_decide_non_priv_owner",
      "perm_decide_priv_flag",
      "perm_decide_priv_file",
    ]) {
      expect(approverReview).not.toContain(permId);
      const challengeRes = await POST(
        chatRequest(APPROVER_TOKEN, "/api/managed/agent-chat", {
          method: "POST",
          body: JSON.stringify({ action: "approve_challenge", permissionId: permId }),
        })
      );
      expect(challengeRes.status).toBe(403);
      const decideRes = await POST(
        chatRequest(APPROVER_TOKEN, "/api/managed/agent-chat", {
          method: "POST",
          body: JSON.stringify({
            action: "decide_permission",
            permissionId: permId,
            decision: "reject-once",
          }),
        })
      );
      expect(decideRes.status).toBe(403);
    }

    // 2. Org admin sees non-private permissions on Review and can decide on a non-private thread,
    //    but CANNOT see or decide on either private thread (usedPrivateNote or private-threads.json).
    const adminReview = await (
      await REVIEW_GET(chatRequest(ADMIN_TOKEN, "/api/managed/review"))
    ).text();
    expect(adminReview).toContain("perm_decide_non_priv_admin");
    expect(adminReview).not.toContain("perm_decide_priv_flag");
    expect(adminReview).not.toContain("perm_decide_priv_file");

    for (const privPermId of ["perm_decide_priv_flag", "perm_decide_priv_file"]) {
      const adminChallengePriv = await POST(
        chatRequest(ADMIN_TOKEN, "/api/managed/agent-chat", {
          method: "POST",
          body: JSON.stringify({ action: "approve_challenge", permissionId: privPermId }),
        })
      );
      expect(adminChallengePriv.status).toBe(403);
      const adminDecidePriv = await POST(
        chatRequest(ADMIN_TOKEN, "/api/managed/agent-chat", {
          method: "POST",
          body: JSON.stringify({
            action: "decide_permission",
            permissionId: privPermId,
            decision: "reject-once",
          }),
        })
      );
      expect(adminDecidePriv.status).toBe(403);
    }

    const adminDecideNonPriv = await POST(
      chatRequest(ADMIN_TOKEN, "/api/managed/agent-chat", {
        method: "POST",
        body: JSON.stringify({
          action: "decide_permission",
          permissionId: "perm_decide_non_priv_admin",
          decision: "reject-once",
        }),
      })
    );
    expect(adminDecideNonPriv.status).toBe(200);

    // 3. Owner (with Approver role) sees and can decide on BOTH their non-private and private threads.
    const ownerReview = await (
      await REVIEW_GET(chatRequest(OWNER_APPROVER_TOKEN, "/api/managed/review"))
    ).text();
    expect(ownerReview).toContain("perm_decide_non_priv_owner");
    expect(ownerReview).toContain("perm_decide_priv_flag");
    expect(ownerReview).toContain("perm_decide_priv_file");

    for (const ownerPermId of [
      "perm_decide_non_priv_owner",
      "perm_decide_priv_flag",
      "perm_decide_priv_file",
    ]) {
      const ownerDecide = await POST(
        chatRequest(OWNER_APPROVER_TOKEN, "/api/managed/agent-chat", {
          method: "POST",
          body: JSON.stringify({
            action: "decide_permission",
            permissionId: ownerPermId,
            decision: "reject-once",
          }),
        })
      );
      expect(ownerDecide.status).toBe(200);
    }
  });
});
