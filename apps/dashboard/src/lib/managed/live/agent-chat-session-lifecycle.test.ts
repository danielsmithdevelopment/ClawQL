import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  AgentChatSessionForbiddenError,
  agentChatSessionUsesPrivateNotesEffect,
  assertCanMutateAgentChatSession,
  filterAgentChatSessionsForActorEffect,
  PRIVATE_THREAD_REDACTED_TITLE,
  redactPrivateSessionForAdminList,
} from "@/lib/managed/live/agent-chat-session-lifecycle";
import {
  appendAgentChatMessage,
  createAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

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
      await writeFile(join(dashDir, "agent-chat-private-threads.json"), "{not-valid-json", "utf8");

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
});
