import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  damageState,
  hasState,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  AGENT_CHAT_DELETED_SESSION_RETENTION_MS,
  AgentChatSessionForbiddenError,
  agentChatSessionUsesPrivateNotesEffect,
  assertCanMutateAgentChatSession,
  deleteAgentChatSessionEffect,
  filterAgentChatSessionsForActorEffect,
  PRIVATE_THREAD_REDACTED_TITLE,
  redactPrivateSessionForAdminList,
  sweepExpiredDeletedAgentSessionsEffect,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  getAgentChatCheckpointEffect,
  persistAgentChatCheckpointEffect,
} from "@/lib/managed/live/agent-chat-checkpoints";
import {
  readCloudTurnSignalEffect,
  touchCloudTurnHeartbeatEffect,
} from "@/lib/managed/live/agent-chat-cloud-turn-signals";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  listAgentChatSessionsEffect,
  mutateAgentChatJournalEffect,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  noteAgentChatDeltaEffect,
  readAgentChatPartialEffect,
  resetAgentChatPartialsForTests,
} from "@/lib/managed/live/runner-channel-partials";

describe("assertCanMutateAgentChatSession", () => {
  const base = createAgentChatSession({
    title: "owned",
    codingAgent: "Cursor",
    providerId: "cursor",
    providerLabel: "Cursor",
    modelId: "Agent default",
    createdByUserId: "user_owner",
  });

  it("allows the owner", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: "user_owner",
        isAdmin: false,
      })
    ).not.toThrow();
  });

  it("allows an org admin for another member's thread", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: "user_other",
        isAdmin: true,
      })
    ).not.toThrow();
  });

  it("forbids a non-owner non-admin", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: "user_other",
        isAdmin: false,
      })
    ).toThrow(AgentChatSessionForbiddenError);
  });

  it("forbids non-admins on legacy sessions without createdByUserId", () => {
    const legacy = { ...base, createdByUserId: null };
    expect(() =>
      assertCanMutateAgentChatSession({
        session: legacy,
        actorUserId: "user_owner",
        isAdmin: false,
      })
    ).toThrow(AgentChatSessionForbiddenError);
    expect(() =>
      assertCanMutateAgentChatSession({
        session: legacy,
        actorUserId: "user_owner",
        isAdmin: true,
      })
    ).not.toThrow();
  });

  it("forbids when actorUserId is missing without treating it as a TypeError", () => {
    expect(() =>
      assertCanMutateAgentChatSession({
        session: base,
        actorUserId: undefined,
        isAdmin: false,
      })
    ).toThrow(AgentChatSessionForbiddenError);
  });

  it("redacts private sessions from an explicit allowlist without leaking title or future fields", () => {
    const rich = {
      ...appendAgentChatMessage(base, "operator", "Secret prompt text"),
      title: "Sensitive owner title",
      providerId: "anthropic",
      providerLabel: "Anthropic",
      modelId: "claude-sonnet",
      usedPrivateNote: true,
      futureSecretField: "MUST_NOT_LEAK_FUTURE_999",
    } as AgentChatSession & { futureSecretField: string };

    const redacted = redactPrivateSessionForAdminList(rich);
    expect(redacted.id).toBe(rich.id);
    expect(redacted.title).toBe(PRIVATE_THREAD_REDACTED_TITLE);
    expect(redacted.createdByUserId).toBe("user_owner");
    expect(redacted.createdAt).toBe(rich.createdAt);
    expect(redacted.updatedAt).toBe(rich.updatedAt);
    expect(redacted.status).toBe(rich.status);
    expect(redacted.usedPrivateNote).toBe(true);
    expect(redacted.messages).toEqual([]);
    expect(redacted.activity).toEqual([]);
    expect(redacted.providerId).toBeNull();
    expect(JSON.stringify(redacted)).not.toContain("Sensitive owner title");
    expect(JSON.stringify(redacted)).not.toContain("Secret prompt text");
    expect(JSON.stringify(redacted)).not.toContain("MUST_NOT_LEAK_FUTURE_999");
    expect("futureSecretField" in redacted).toBe(false);
  });

  it("fails closed to private when the company folder cannot be found or private-thread file is corrupt", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-lifecycle-failclosed-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAWQL_HOME: home,
        CLAWQL_MANAGED_MULTI_TENANT: "1",
      };
      // Invalid orgId cannot resolve a managed home -> must fail closed to true.
      const missingFolderPrivate = await Effect.runPromise(
        agentChatSessionUsesPrivateNotesEffect({
          session: base,
          orgId: "../escape",
          env,
        })
      );
      expect(missingFolderPrivate).toBe(true);

      const missingFolderFiltered = await Effect.runPromise(
        filterAgentChatSessionsForActorEffect({
          sessions: [base],
          orgId: "../escape",
          actorUserId: "user_admin",
          isAdmin: true,
          env,
        })
      );
      expect(missingFolderFiltered).toHaveLength(1);
      expect(missingFolderFiltered[0]?.title).toBe(PRIVATE_THREAD_REDACTED_TITLE);

      // Corrupt Dashboard/agent-chat-private-threads.json -> must fail closed for all threads in one read.
      const dashDir = join(home, "orgs", "org_corrupt", "Dashboard");
      await mkdir(dashDir, { recursive: true });
      await damageState(join(dashDir, "agent-chat-private-threads.json"), env, "{not-valid-json");

      const corruptFiltered = await Effect.runPromise(
        filterAgentChatSessionsForActorEffect({
          sessions: [base],
          orgId: "org_corrupt",
          actorUserId: "user_admin",
          isAdmin: true,
          env,
        })
      );
      expect(corruptFiltered).toHaveLength(1);
      expect(corruptFiltered[0]?.title).toBe(PRIVATE_THREAD_REDACTED_TITLE);
    } finally {
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("T35 Decision 8: deleteAgentChatSessionEffect immediately deletes partials, cloud-turn, and checkpoints, and 30-day sweep hard-deletes expired threads", async () => {
    resetAgentChatPartialsForTests();
    const home = await mkdtemp(join(tmpdir(), "clawql-lifecycle-t35-8-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CLAWQL_HOME: home,
        CLAWQL_MANAGED_MULTI_TENANT: "1",
      };
      const orgId = "org_thread_ttl";
      const freshSession = createAgentChatSession({
        title: "Fresh thread",
        codingAgent: null,
        providerId: "anthropic",
        providerLabel: "Anthropic",
        modelId: "claude-sonnet",
        createdByUserId: "usr_owner",
      });
      const oldSession = {
        ...createAgentChatSession({
          title: "Expired soft-deleted thread",
          codingAgent: null,
          providerId: "anthropic",
          providerLabel: "Anthropic",
          modelId: "claude-sonnet",
          createdByUserId: "usr_owner",
        }),
        deletedAt: new Date(Date.now() - AGENT_CHAT_DELETED_SESSION_RETENTION_MS - 60_000).toISOString(),
      };
      const recentDeletedSession = {
        ...createAgentChatSession({
          title: "Recent soft-deleted thread (10d)",
          codingAgent: null,
          providerId: "anthropic",
          providerLabel: "Anthropic",
          modelId: "claude-sonnet",
          createdByUserId: "usr_owner",
        }),
        deletedAt: new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString(),
      };

      await Effect.runPromise(
        mutateAgentChatJournalEffect({
          orgId,
          env,
          mutate: () => ({
            sessions: [freshSession, oldSession, recentDeletedSession],
            result: undefined,
          }),
        })
      );

      // Seed partial, cloud-turn signal, and checkpoint for freshSession.
      await Effect.runPromise(
        noteAgentChatDeltaEffect({
          orgId,
          sessionId: freshSession.id,
          messageId: "m1",
          textDelta: "partial text",
          seq: 1,
          env,
        })
      );
      await Effect.runPromise(
        touchCloudTurnHeartbeatEffect({
          orgId,
          sessionId: freshSession.id,
          env,
        })
      );
      const ckpt = await Effect.runPromise(
        persistAgentChatCheckpointEffect({
          orgId,
          sessionId: freshSession.id,
          changes: [],
          env,
        })
      );

      expect(
        await Effect.runPromise(
          readAgentChatPartialEffect({ orgId, sessionId: freshSession.id, env })
        )
      ).toBeTruthy();
      expect(
        await Effect.runPromise(
          readCloudTurnSignalEffect({ orgId, sessionId: freshSession.id, env })
        )
      ).toBeTruthy();
      expect(
        await Effect.runPromise(
          getAgentChatCheckpointEffect({
            orgId,
            sessionId: freshSession.id,
            checkpointId: ckpt.id,
            env,
          })
        )
      ).toBeTruthy();

      // Deleting the thread immediately removes partials, cloud-turn, and checkpoints.
      await Effect.runPromise(
        deleteAgentChatSessionEffect({
          sessionId: freshSession.id,
          orgId,
          actor: "owner@example.com",
          actorUserId: "usr_owner",
          isAdmin: false,
          env,
        })
      );

      for (const folder of ["agent-chat-partials", "agent-chat-cloud-turn"]) {
        const path = join(home, "orgs", orgId, "Dashboard", folder, `${freshSession.id}.json`);
        expect(await hasState(path, env)).toBe(false);
      }
      await expect(
        access(join(home, "orgs", orgId, "Dashboard", "agent-checkpoints", freshSession.id))
      ).rejects.toThrow();

      // 30-day sweep hard-deletes ONLY oldSession (>=30d); recentDeletedSession (10d) & freshSession (0d) stay.
      const swept = await Effect.runPromise(
        sweepExpiredDeletedAgentSessionsEffect({ orgId, env })
      );
      expect(swept.hardDeletedSessions).toBe(1);
      expect(swept.deletedSessionIds).toEqual([oldSession.id]);

      const remaining = await Effect.runPromise(
        listAgentChatSessionsEffect({ orgId, env, includeArchived: true, includeDeleted: true })
      );
      expect(remaining.map((s) => s.id).sort()).toEqual(
        [freshSession.id, recentDeletedSession.id].sort()
      );
    } finally {
      resetAgentChatPartialsForTests();
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
