import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  clearAgentPermissionWaitersForTests,
  isHighTierAgentChatPermission,
  isHighTierPermissionPrompt,
  permissionArgumentDigest,
  permissionTimeoutMs,
  waitForAgentPermission,
} from "@/lib/managed/live/agent-chat-permissions";
import { decideAgentChatPermissionEffect } from "@/lib/managed/live/agent-chat-turn";
import {
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-perm-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS: "2000",
    // Unit tests pass a shape-only proof; cryptographic verify runs in the route (B3).
    // Skip flag is double-gated like isE2eApprovalProof (non-production + e2e harness).
    NODE_ENV: "test",
    CLAWQL_E2E_HARNESS: "1",
    CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
  };
}

describe("agent chat durable permissions", () => {
  it("digests arguments stably and detects high-tier prompts", () => {
    expect(permissionArgumentDigest({ tool: "write", path: "a.ts" })).toMatch(/^sha256:/);
    expect(permissionArgumentDigest({ tool: "write", path: "a.ts" })).toBe(
      permissionArgumentDigest({ tool: "write", path: "a.ts" })
    );
    expect(isHighTierPermissionPrompt("Write src/app.ts")).toBe(true);
    expect(isHighTierPermissionPrompt("Read README.md")).toBe(false);
    expect(isHighTierPermissionPrompt("Push branch and open pull request")).toBe(true);
    expect(
      isHighTierAgentChatPermission({
        prompt: "Open a pull request",
        argumentsJson: JSON.stringify({ kind: "open_pull_request" }),
      })
    ).toBe(true);
  });

  it("defaults park timeout to 30 minutes and honors CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS", () => {
    expect(permissionTimeoutMs({})).toBe(30 * 60_000);
    expect(permissionTimeoutMs({ CLAWQL_AGENT_CHAT_PERMISSION_TIMEOUT_MS: "120000" })).toBe(
      120_000
    );
  });

  it("wakes a waiter from the journal after in-process waiters are cleared", async () => {
    const home = await tempHome();
    await mkdir(join(home, "Dashboard"), { recursive: true });
    const env = liveEnv(home);
    const permissionId = "perm_survives_restart";
    const sessionId = "acs_parked";

    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            id: sessionId,
            title: "Parked",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: permissionId,
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
              wormEntryId: null,
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
            workspaceLabel: null,
            activity: [],
            changes: [],
            queued: [],
            checkpointRef: null,
            lastPermissionDecision: null,
            runnerKind: null,
            hostLabel: null,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: true };
        },
      })
    );

    const waiting = waitForAgentPermission({
      permissionId,
      timeoutMs: 2000,
      orgId: "org_live",
      env,
      sessionId,
    });

    // Decision durability only: empty the in-process Map; journal still parks.
    // Does not kill an ACP child — real console restart still drops local_fallback agents (Track D).
    clearAgentPermissionWaitersForTests();

    await Effect.runPromise(
      decideAgentChatPermissionEffect({
        permissionId,
        decision: "allow-once",
        orgId: "org_live",
        actor: "dana@example.test",
        env,
        argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
        approvalProof: { method: "webauthn", response: { test: true } },
      })
    );

    const outcome = await waiting;
    expect(outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
  });

  it("refuses allow when the argument digest no longer matches", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            id: "acs_digest",
            title: "Digest",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: "perm_digest",
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
              wormEntryId: null,
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
            workspaceLabel: null,
            activity: [],
            changes: [],
            queued: [],
            checkpointRef: null,
            lastPermissionDecision: null,
            runnerKind: null,
            hostLabel: null,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: true };
        },
      })
    );

    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: "perm_digest",
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
          argumentDigest: permissionArgumentDigest({ path: "src/other.ts" }),
          approvalProof: { method: "webauthn", response: { test: true } },
        })
      )
    ).rejects.toThrow(/digest mismatch/);
  });

  it("requires a passkey proof for high-tier allow", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            id: "acs_high",
            title: "High",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: "perm_high",
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
              wormEntryId: null,
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
            workspaceLabel: null,
            activity: [],
            changes: [],
            queued: [],
            checkpointRef: null,
            lastPermissionDecision: null,
            runnerKind: null,
            hostLabel: null,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: true };
        },
      })
    );

    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: "perm_high",
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
        })
      )
    ).rejects.toThrow(/Passkey required/);
  });

  it("refuses skip-flag allow in production even with a stub proof", async () => {
    const home = await tempHome();
    const env = {
      ...liveEnv(home),
      NODE_ENV: "production",
      CLAWQL_CONNECTION_SECRETS_KEY: "a".repeat(64),
      CLAWQL_E2E_HARNESS: "1",
      CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: "1",
    };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            id: "acs_prod_skip",
            title: "Prod skip",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: "perm_prod_skip",
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
              wormEntryId: null,
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
            workspaceLabel: null,
            activity: [],
            changes: [],
            queued: [],
            checkpointRef: null,
            lastPermissionDecision: null,
            runnerKind: null,
            hostLabel: null,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: true };
        },
      })
    );

    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: "perm_prod_skip",
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
          approvalProof: { method: "webauthn", response: { test: true } },
        })
      )
    ).rejects.toThrow(/Passkey required/);
  });

  it("refuses a shape-only proof when WebAuthn verify was not done", async () => {
    const home = await tempHome();
    const env = {
      ...liveEnv(home),
      CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: undefined,
    };
    delete env.CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY;
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            id: "acs_verify",
            title: "Verify",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: "perm_verify",
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
              wormEntryId: null,
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
            workspaceLabel: null,
            activity: [],
            changes: [],
            queued: [],
            checkpointRef: null,
            lastPermissionDecision: null,
            runnerKind: null,
            hostLabel: null,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: true };
        },
      })
    );

    await expect(
      Effect.runPromise(
        decideAgentChatPermissionEffect({
          permissionId: "perm_verify",
          decision: "allow-once",
          orgId: "org_live",
          actor: "dana@example.test",
          env,
          approvalProof: { method: "webauthn", response: { test: true } },
        })
      )
    ).rejects.toThrow(/Passkey required/);
  });

  it("resolves reject-once when a parked permission times out (ACG-10)", async () => {
    const home = await tempHome();
    await mkdir(join(home, "Dashboard"), { recursive: true });
    const env = liveEnv(home);
    const permissionId = "perm_timeout";
    const sessionId = "acs_timeout";
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => {
          const next = {
            id: sessionId,
            title: "Parked",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: permissionId,
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: permissionArgumentDigest({ path: "src/app.ts" }),
              wormEntryId: null,
              argumentsJson: JSON.stringify({ path: "src/app.ts" }),
              decision: null,
              decidedBy: null,
              decidedAt: null,
            },
            workspaceLabel: null,
            activity: [],
            changes: [],
            queued: [],
            checkpointRef: null,
            lastPermissionDecision: null,
            runnerKind: null,
            hostLabel: null,
          };
          return { sessions: replaceAgentChatSession(sessions, next), result: true };
        },
      })
    );
    const outcome = await waitForAgentPermission({
      permissionId,
      timeoutMs: 80,
      orgId: "org_live",
      env,
      sessionId,
    });
    expect(outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  });
});
