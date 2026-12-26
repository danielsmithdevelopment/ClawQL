/**
 * Track B3 — high-tier Agent Chat allow requires a verified passkey.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import { enrollApproveCredentialEffect } from "@/lib/managed/approve-webauthn";
import { permissionArgumentDigest } from "@/lib/managed/live/agent-chat-permissions";
import {
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "@/lib/managed/live/agent-session-journal";
import {
  applyManagedEnv,
  makeClawqlHome,
  managedRequest,
  ensureInternalWireMember,
  provisionInternalWireOrg,
  startSupabaseStub,
  type SupabaseStub,
} from "@/test-utils/d6b-wire-harness";
import { corruptAssertionSignature, createSoftAuthenticator } from "@/test-utils/soft-webauthn";

const ORG = "org_agent_chat_b3";

describe("Agent Chat high-tier passkey wire (B3)", () => {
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
    "CLAWQL_CONSOLE_ORIGIN",
    "CLAWQL_PASSKEY_RP_ID",
    "CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY",
  ] as const;

  beforeEach(async () => {
    for (const k of envKeys) prevEnv[k] = process.env[k];
    stub = await startSupabaseStub();
    home = await makeClawqlHome("clawql-agent-chat-b3-");
    applyManagedEnv({
      home,
      stub,
      extra: {
        CLAWQL_MANAGED_MULTI_TENANT: "1",
        CLAWQL_CONSOLE_ORIGIN: "http://localhost:3040",
        CLAWQL_PASSKEY_RP_ID: "localhost",
        CLAWQL_AGENT_CHAT_SKIP_WEBAUTHN_VERIFY: undefined,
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

  async function register(
    token: string,
    user: {
      id: string;
      email: string;
      app_metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    stub.users.set(token, {
      id: user.id,
      email: user.email,
      app_metadata: user.app_metadata ?? {},
      user_metadata: {},
    });
    const orgId = typeof user.app_metadata?.org_id === "string" ? user.app_metadata.org_id : "";
    if (orgId) {
      await ensureInternalWireMember({ orgId, userId: user.id, email: user.email });
    }
  }

  async function parkHighTierPermission(
    permissionId: string,
    ownerUserId: string
  ): Promise<string> {
    const digest = permissionArgumentDigest({ path: "src/app.ts" });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => {
          const next = {
            id: "acs_b3",
            title: "B3",
            status: "waiting_approval" as const,
            permissionPolicy: "approval-required" as const,
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: ownerUserId,
            reason: null,
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:01:00.000Z",
            messages: [],
            pendingPermission: {
              id: permissionId,
              prompt: "Write src/app.ts",
              createdAt: "2026-12-17T08:01:00.000Z",
              argumentDigest: digest,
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
    return digest;
  }

  it("refuses high-tier allow without a passkey", async () => {
    const token = "tok-b3-noproof";
    await register(token, {
      id: "user-b3-noproof",
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG, org_name: "B3" },
    });
    await parkHighTierPermission("perm_b3_noproof", "user-b3-noproof");
    const { POST } = await import("./route");
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        body: JSON.stringify({
          action: "decide_permission",
          permissionId: "perm_b3_noproof",
          decision: "allow-once",
        }),
      })
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: string };
    expect(body.error ?? "").toMatch(/Passkey required/i);
  });

  it("allows high-tier after a verified passkey bound to argumentDigest", async () => {
    const token = "tok-b3-ok";
    const userId = "user-b3-ok";
    await register(token, {
      id: userId,
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG, org_name: "B3" },
    });
    const soft = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: userId,
          credentialId: soft.credentialId,
          publicKeyBase64Url: soft.publicKeyCoseBase64Url,
          counter: 0,
          canApprove: true,
          transports: ["internal"],
          orgId: ORG,
        },
        process.env
      )
    );
    const digest = await parkHighTierPermission("perm_b3_ok", userId);
    const { POST } = await import("./route");
    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "approve_challenge",
          permissionId: "perm_b3_ok",
        }),
      })
    );
    expect(challengeRes.status).toBe(200);
    const challenged = (await challengeRes.json()) as {
      challenge?: string;
      changeHash?: string;
    };
    expect(challenged.challenge).toBeTruthy();
    expect(challenged.changeHash).toBe(digest);
    const assertion = soft.signAssertion({
      challenge: challenged.challenge!,
      rpId: "localhost",
      origin: "http://localhost:3040",
      counter: 1,
    });
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "decide_permission",
          permissionId: "perm_b3_ok",
          decision: "allow-once",
          argumentDigest: digest,
          approvalProof: { method: "webauthn", response: assertion },
        }),
      })
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session?: { pendingPermission?: unknown; lastPermissionDecision?: { decision?: string } };
    };
    expect(body.session?.pendingPermission).toBeNull();
    expect(body.session?.lastPermissionDecision?.decision).toBe("allow-once");
  });

  it("refuses a corrupted assertion and leaves the permission parked", async () => {
    const token = "tok-b3-bad";
    const userId = "user-b3-bad";
    await register(token, {
      id: userId,
      email: "approver@example.com",
      app_metadata: { role: "Approver", org_id: ORG, org_name: "B3" },
    });
    const soft = createSoftAuthenticator();
    await Effect.runPromise(
      enrollApproveCredentialEffect(
        {
          subjectId: userId,
          credentialId: soft.credentialId,
          publicKeyBase64Url: soft.publicKeyCoseBase64Url,
          counter: 0,
          canApprove: true,
          transports: ["internal"],
          orgId: ORG,
        },
        process.env
      )
    );
    await parkHighTierPermission("perm_b3_bad", userId);
    const { POST } = await import("./route");
    const challengeRes = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "approve_challenge",
          permissionId: "perm_b3_bad",
        }),
      })
    );
    expect(challengeRes.status).toBe(200);
    const challenged = (await challengeRes.json()) as { challenge?: string };
    const good = soft.signAssertion({
      challenge: challenged.challenge!,
      rpId: "localhost",
      origin: "http://localhost:3040",
      counter: 1,
    });
    const bad = corruptAssertionSignature(good);
    const res = await POST(
      managedRequest(token, {
        method: "POST",
        host: "localhost:3040",
        body: JSON.stringify({
          action: "decide_permission",
          permissionId: "perm_b3_bad",
          decision: "allow-once",
          approvalProof: { method: "webauthn", response: bad },
        }),
      })
    );
    expect(res.status).toBe(403);
    const listed = await Effect.runPromise(
      (await import("@/lib/managed/live/agent-session-journal")).listAgentChatSessionsEffect({
        orgId: ORG,
      })
    );
    expect(listed.find((row) => row.id === "acs_b3")?.pendingPermission?.id).toBe("perm_b3_bad");
  });
});
