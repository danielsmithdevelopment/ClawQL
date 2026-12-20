import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mintAgentChatTurnTokenEffect } from "clawql-auth";
import { POST } from "./route";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

const SECRET = "test-mcp-oauth-signing-secret-32b!!";

const parentRepository = {
  owner: "acme",
  name: "widgets",
  fullName: "acme/widgets",
  ref: "main",
  cloneUrl: "https://github.com/acme/widgets.git",
  headSha: "abc1234",
  provisionedAt: "2026-12-19T00:00:00.000Z",
  repositoryId: "repo_abc123",
  materialization: "worktree" as const,
  baseHeadSha: "abc1234",
};

describe("agent chat env API", () => {
  const prev: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_MANAGED_DATA_SOURCE",
    "CLAWQL_CONSOLE_SURFACE",
    "CLAWQL_MCP_OAUTH_SIGNING_SECRET",
  ] as const;
  let home = "";
  let parentId = "";

  beforeEach(async () => {
    for (const key of keys) prev[key] = process.env[key];
    home = await mkdtemp(join(tmpdir(), "clawql-agent-env-api-"));
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_MANAGED_DATA_SOURCE = "live";
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.CLAWQL_MCP_OAUTH_SIGNING_SECRET = SECRET;
    const parent = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env: process.env,
        mutate: (sessions) => {
          const next = createAgentChatSession({
            title: "Parent work",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            repository: parentRepository,
            createdByUserId: "user_ops",
          });
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    parentId = parent.id;
  });

  afterEach(() => {
    for (const key of keys) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  });

  async function mint(sessionId: string): Promise<string> {
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_live",
        sessionId,
        actorSub: "user_ops",
        env: process.env,
      })
    );
    return minted.accessToken;
  }

  it("starts a child from an agent-scoped turn token bound to the parent repository", async () => {
    const token = await mint(parentId);
    const response = await POST(
      new Request("http://console.local/api/managed/agent-chat/env", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation: "start_child" }),
      })
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok?: boolean;
      child?: { parentSessionId?: string; repositoryFullName?: string; permissionPolicy?: string };
    };
    expect(body.ok).toBe(true);
    expect(body.child?.parentSessionId).toBe(parentId);
    expect(body.child?.repositoryFullName).toBe("acme/widgets");
    expect(body.child?.permissionPolicy).toBe("approval-required");
  });

  it("refuses a child repository override on the agent-scoped API", async () => {
    const token = await mint(parentId);
    const started = await POST(
      new Request("http://console.local/api/managed/agent-chat/env", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation: "start_child" }),
      })
    );
    const startedBody = (await started.json()) as { child?: { id?: string } };
    const childId = startedBody.child?.id ?? "";
    const childToken = await mint(childId);
    const refused = await POST(
      new Request("http://console.local/api/managed/agent-chat/env", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${childToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation: "start_child", repository: "other/repo" }),
      })
    );
    expect(refused.status).toBe(400);
    const refusedBody = (await refused.json()) as { error?: string };
    expect(refusedBody.error).toMatch(/cannot start another child/);
  });

  it("refuses a body org that differs from the turn token org", async () => {
    const token = await mint(parentId);
    const refused = await POST(
      new Request("http://console.local/api/managed/agent-chat/env", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation: "list", orgId: "org_other" }),
      })
    );
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { error?: string };
    expect(body.error).toMatch(/parent turn org/);
  });

  it("does not open another org's journal with a turn token for that org", async () => {
    const minted = await Effect.runPromise(
      mintAgentChatTurnTokenEffect({
        orgId: "org_other",
        sessionId: parentId,
        actorSub: "user_other",
        env: process.env,
      })
    );
    const refused = await POST(
      new Request("http://console.local/api/managed/agent-chat/env", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${minted.accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation: "list" }),
      })
    );
    expect(refused.status).toBe(404);
    const body = (await refused.json()) as { error?: string };
    expect(body.error).toMatch(/not found/i);
  });
});
