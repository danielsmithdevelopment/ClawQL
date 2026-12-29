import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { readStateText } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  createAgentChatGuestLinkEffect,
  GUEST_SECRET_REDACTIONS,
  guestViewContainsSecrets,
  hashAgentChatGuestToken,
  mintAgentChatGuestToken,
  readAgentChatGuestViewEffect,
  redactAgentChatGuestText,
  refuseAgentChatGuestWrite,
  resolveAgentChatGuestLinkPathEffect,
  revokeAgentChatGuestLinkEffect,
} from "./agent-chat-guest-links";
import {
  appendAgentChatActivity,
  appendAgentChatMessage,
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";

async function tempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clawql-agent-chat-guest-"));
}

function liveEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAWQL_HOME: home,
    CLAWQL_MANAGED_MULTI_TENANT: "0",
    CLAWQL_MANAGED_DATA_SOURCE: "live",
    NODE_ENV: "test",
  };
}

async function seedThread(input: {
  readonly orgId: string;
  readonly env: NodeJS.ProcessEnv;
  readonly title?: string;
}): Promise<string> {
  const saved = await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: input.orgId,
      env: input.env,
      mutate: (sessions) => {
        let next = createAgentChatSession({
          title: input.title ?? "Guest seed",
          codingAgent: "Cursor",
          providerId: "cursor",
          providerLabel: "Cursor",
          modelId: "Agent default",
          createdByUserId: "user_member",
          repository: {
            owner: "acme",
            name: "widgets",
            fullName: "acme/widgets",
            ref: "main",
            cloneUrl: "https://x-access-token:ghp_secretclone@github.com/acme/widgets.git",
            headSha: null,
            provisionedAt: null,
          },
        });
        next = appendAgentChatMessage(next, "operator", "please add a file");
        next = appendAgentChatMessage(next, "agent", "added README.md");
        next = appendAgentChatActivity(
          next,
          "tool",
          "Write README.md",
          "parked for a person at /tmp/clawql-guest-home/Dashboard/agent-workspaces/acs_guest/README.md via https://x-access-token:ghp_secretclone@github.com/acme/widgets.git",
          {
            policyDecision: { outcome: "parked", ruleId: "agent-chat.acp.permission.park" },
          }
        );
        next = {
          ...next,
          workspaceLabel: "/tmp/clawql-guest-home/Dashboard/agent-workspaces/acs_guest",
          lastPermissionDecision: {
            id: "perm_guest",
            decision: "allow-once",
            decidedBy: "ops@example.com",
            decidedAt: "2026-12-19T12:00:00.000Z",
            argumentDigest: "sha256:deadbeef",
          },
          pendingPermission: {
            id: "perm_open",
            prompt: "Allow writing README.md",
            createdAt: "2026-12-19T12:01:00.000Z",
            argumentDigest: "sha256:cafe",
            wormEntryId: null,
            argumentsJson: '{"token":"sk-live-secret"}',
            decision: null,
            decidedBy: null,
            decidedAt: null,
          },
          lastCommandResult: {
            kind: "shell",
            command: "echo hi",
            exitCode: 0,
            signal: null,
            output: "AWS_SECRET_ACCESS_KEY=should-not-leak",
            passed: true,
            at: "2026-12-19T12:02:00.000Z",
          },
        };
        return { sessions: replaceAgentChatSession(sessions, next), result: next };
      },
    })
  );
  return saved.id;
}

describe("Agent Chat guest links", () => {
  it("lets a guest read the transcript and recorded decisions", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_guest_a";
    const sessionId = await seedThread({ orgId, env });

    const created = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId,
        sessionId,
        actorUserId: "user_member",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mintAgentChatGuestToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.path).toContain("/agent-chat/guest?");
    expect(created.link.scope).toBe("read");

    const view = await Effect.runPromise(
      readAgentChatGuestViewEffect({ orgId, token: created.token, env })
    );
    expect(view.readOnly).toBe(true);
    expect(view.messages.map((row) => row.text)).toEqual(["please add a file", "added README.md"]);
    expect(view.decisions.some((row) => row.outcome === "parked")).toBe(true);
    expect(view.decisions.some((row) => row.outcome === "allow-once")).toBe(true);
    expect(view.pendingDecision?.prompt).toBe("Allow writing README.md");
    expect(
      guestViewContainsSecrets(view, [
        created.token,
        "ghp_secretclone",
        "sk-live-secret",
        "AWS_SECRET_ACCESS_KEY",
        "should-not-leak",
        "/tmp/clawql-guest-home/Dashboard/agent-workspaces/acs_guest",
        "agent-workspaces/acs_guest",
      ])
    ).toBe(false);
    expect(JSON.stringify(view)).not.toMatch(/visualReply|data:image/);
    expect(view).not.toHaveProperty("workspaceLabel");
    expect(view).not.toHaveProperty("repository");
    expect(view).not.toHaveProperty("lastCommandResult");

    const storedPath = await Effect.runPromise(resolveAgentChatGuestLinkPathEffect({ orgId, env }));
    const stored = await readStateText(storedPath, env);
    expect(stored).not.toContain(created.token);
    expect(stored).toContain(hashAgentChatGuestToken(created.token));

    const journal = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId, env })
    );
    expect(journal?.activity.some((row) => row.title === "Guest link created")).toBe(true);
    expect(JSON.stringify(journal?.activity ?? [])).not.toContain(created.token);
  });

  it("fails closed when the guest link has expired", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_guest_exp";
    const sessionId = await seedThread({ orgId, env });
    const createdAt = new Date("2026-12-19T00:00:00.000Z");
    const created = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId,
        sessionId,
        actorUserId: "user_member",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
        now: createdAt,
      })
    );

    const expired = await Effect.runPromiseExit(
      readAgentChatGuestViewEffect({
        orgId,
        token: created.token,
        env,
        now: new Date("2026-12-19T02:00:00.000Z"),
      })
    );
    expect(expired._tag).toBe("Failure");
    if (expired._tag === "Failure") {
      expect(String(expired.cause)).toMatch(/Guest link is not valid/);
    }
  });

  it("fails closed after revoke and journals the revoke", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_guest_rev";
    const sessionId = await seedThread({ orgId, env });
    const created = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId,
        sessionId,
        actorUserId: "user_member",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );

    const revoked = await Effect.runPromise(
      revokeAgentChatGuestLinkEffect({
        orgId,
        sessionId,
        linkId: created.link.linkId,
        actorUserId: "user_member",
        actor: "member@example.com",
        env,
      })
    );
    expect(revoked.status).toBe("revoked");

    const after = await Effect.runPromiseExit(
      readAgentChatGuestViewEffect({ orgId, token: created.token, env })
    );
    expect(after._tag).toBe("Failure");

    const journal = await Effect.runPromise(
      getAgentChatSessionEffect({ id: sessionId, orgId, env })
    );
    expect(journal?.activity.some((row) => row.title === "Guest link revoked")).toBe(true);
  });

  it("fails closed for a token presented against the wrong org", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const sessionA = await seedThread({ orgId: "org_guest_a", env, title: "Org A" });
    await seedThread({ orgId: "org_guest_b", env, title: "Org B" });
    const created = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId: "org_guest_a",
        sessionId: sessionA,
        actorUserId: "user_member",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );

    const wrongOrg = await Effect.runPromiseExit(
      readAgentChatGuestViewEffect({
        orgId: "org_guest_b",
        token: created.token,
        env,
      })
    );
    expect(wrongOrg._tag).toBe("Failure");
    if (wrongOrg._tag === "Failure") {
      expect(String(wrongOrg.cause)).toMatch(/Guest link is not valid/);
    }
  });

  it("refuses a guest write attempt", () => {
    const error = refuseAgentChatGuestWrite();
    expect(error.status).toBe(403);
    expect(error.message).toBe("Guest links are read-only");
  });

  it("redacts a fake API key inside a guest-visible message", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_guest_key";
    const fakeKey = "sk-fakeabcdefghijklmnopqrstuvwxyz012345";
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Key seed",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: "user_member",
          });
          next = appendAgentChatMessage(next, "operator", `please use ${fakeKey}`);
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    const created = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId,
        sessionId: saved.id,
        actorUserId: "user_member",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );
    const view = await Effect.runPromise(
      readAgentChatGuestViewEffect({ orgId, token: created.token, env })
    );
    expect(view.messages[0]?.text).toContain("[API key omitted]");
    expect(view.messages[0]?.text).not.toContain(fakeKey);
    expect(guestViewContainsSecrets(view, [fakeKey])).toBe(false);
  });

  it.each([
    ["cqk", "cqk_aaaaaaaaaaaaaaaa_fakesecretvalue123"],
    ["clpair", "clpair_orgdemo.abcdefghijklmnopqrstuvwxyz012345"],
    ["clrnr", "clrnr_orgdemo.runner1.abcdefghijklmnopqrstuvwxyz012345"],
    [
      "github_pat",
      "github_pat_11AAAAAAA0abcdefghijklmnopqrstuv_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUV",
    ],
    ["gho", "gho_abcdefghijklmnopqrstuvwxyz0123456789AB"],
    ["aiza", "AIzaSyA-fakeGoogleApiKey0123456789abcde"],
    ["sk_live", "sk_live_fakeStripeKey0123456789"],
    [
      "private-key",
      "-----BEGIN PRIVATE KEY-----\nMIIBfakeprivatekeyblock\n-----END PRIVATE KEY-----",
    ],
    ["bearer", "Bearer fakeBearerTokenValue123"],
    ["sk", "sk-fakeabcdefghijklmnopqrstuvwxyz012345"],
    ["ghp", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
  ] as const)("redacts %s from guest-visible text", (id, secret) => {
    expect(GUEST_SECRET_REDACTIONS.some((row) => row.id === id)).toBe(true);
    const redacted = redactAgentChatGuestText(`please use ${secret} now`);
    expect(redacted).not.toContain(secret);
    expect(redacted).toMatch(/omitted/);
  });

  it("redacts each shared secret pattern inside a guest-visible message", async () => {
    const home = await tempHome();
    const env = liveEnv(home);
    const orgId = "org_guest_keys";
    const secrets = [
      "cqk_aaaaaaaaaaaaaaaa_fakesecretvalue123",
      "clpair_orgdemo.abcdefghijklmnopqrstuvwxyz012345",
      "clrnr_orgdemo.runner1.abcdefghijklmnopqrstuvwxyz012345",
      "github_pat_11AAAAAAA0abcdefghijklmnopqrstuv_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUV",
      "gho_abcdefghijklmnopqrstuvwxyz0123456789AB",
      "AIzaSyA-fakeGoogleApiKey0123456789abcde",
      "sk_live_fakeStripeKey0123456789",
      "Bearer fakeBearerTokenValue123",
    ];
    const saved = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          let next = createAgentChatSession({
            title: "Key seed",
            codingAgent: "Cursor",
            providerId: "cursor",
            providerLabel: "Cursor",
            modelId: "Agent default",
            createdByUserId: "user_member",
          });
          next = appendAgentChatMessage(next, "operator", secrets.join(" "));
          return { sessions: replaceAgentChatSession(sessions, next), result: next };
        },
      })
    );
    const created = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId,
        sessionId: saved.id,
        actorUserId: "user_member",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );
    const view = await Effect.runPromise(
      readAgentChatGuestViewEffect({ orgId, token: created.token, env })
    );
    expect(guestViewContainsSecrets(view, secrets)).toBe(false);
  });
});
