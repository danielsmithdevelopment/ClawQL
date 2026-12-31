/**
 * T24b unique-word coverage for guest links and phone alerts.
 */
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { seedState } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";
import { LOCAL_ONLY_DOCUMENT_POLICY } from "clawql-core/data-policy";

import {
  buildAgentChatParkPushMessages,
  notifyAgentChatParkedEffect,
} from "./agent-chat-push";
import {
  createAgentChatGuestLinkEffect,
  readAgentChatGuestViewEffect,
  toAgentChatGuestView,
} from "./agent-chat-guest-links";
import {
  appendAgentChatMessage as appendMsg,
  createAgentChatSession as createSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
} from "./agent-session-journal";
import { registerManagedPushDeviceEffect } from "./devices-push";

const UNIQUE = "uniqDocWordT24bGuestPush_9a02";

async function liveEnv(): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await mkdtemp(join(tmpdir(), "clawql-t24b-guest-push-"));
  return {
    home,
    env: {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      NODE_ENV: "test",
      CLAWQL_PUBLIC_APP_ORIGIN: "https://cloud.ontologiql.com",
    },
  };
}

describe("T24b unique-word guest links and phone alerts", () => {
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    const setup = await liveEnv();
    env = setup.env;
    await mkdir(join(setup.home, "Dashboard"), { recursive: true });
    await seedState(
      join(setup.home, "Dashboard", "data-policy.json"),
      {
        version: 1,
        documents: "local_only",
        allowedProviders: [],
        changedBy: "admin",
        changedAt: "2026-12-25T00:00:00.000Z",
      },
      env
    );
  });

  it("omits withheld document text from guest views", () => {
    const session = appendMsg(
      createSession({
        title: "Contract",
        codingAgent: null,
        providerId: "local",
        providerLabel: "Local model",
        modelId: "llama",
      }),
      "operator",
      `Please read Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    const view = toAgentChatGuestView(session, new Date().toISOString(), LOCAL_ONLY_DOCUMENT_POLICY);
    expect(JSON.stringify(view)).not.toContain(UNIQUE);
    expect(view.messages[0]?.text).toContain("local-only document text omitted");
  });

  it("refuses guest links for a local-only thread", async () => {
    const withDoc = appendMsg(
      createSession({
        title: "Locked",
        codingAgent: null,
        providerId: "local",
        providerLabel: "Local model",
        modelId: "llama",
      }),
      "operator",
      `Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, { ...withDoc, localOnly: true }),
          result: withDoc,
        }),
      })
    );

    const exit = await Effect.runPromiseExit(
      createAgentChatGuestLinkEffect({
        orgId: "org_live",
        sessionId: withDoc.id,
        actorUserId: "user_1",
        actor: "admin@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(String(exit.cause)).toMatch(/guest link/i);
    }
  });

  it("never sends the unique word in a park push body", () => {
    const messages = buildAgentChatParkPushMessages({
      tokens: ["ExponentPushToken[test]"],
      sessionId: "acs_1",
      permissionId: "perm_1",
      prompt: `Allow reading contract ${UNIQUE} source:untrusted-upload`,
      apiBase: "https://cloud.ontologiql.com",
      policy: LOCAL_ONLY_DOCUMENT_POLICY,
    });
    expect(JSON.stringify(messages)).not.toContain(UNIQUE);
    expect(messages[0]?.body).toContain("local-only document text omitted");
  });

  it("posts sanitized park prompts to Expo", async () => {
    await Effect.runPromise(
      registerManagedPushDeviceEffect({
        orgId: "org_live",
        env,
        token: "ExponentPushToken[t24b]",
        platform: "ios",
        label: "Phone",
        userId: "user_1",
      })
    );
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    await Effect.runPromise(
      notifyAgentChatParkedEffect({
        orgId: "org_live",
        sessionId: "acs_park",
        permissionId: "perm_park",
        prompt: `Write /tmp/${UNIQUE} source:untrusted-upload`,
        env,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    );
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(String((init as RequestInit).body)).not.toContain(UNIQUE);
  });

  it("omits local-only thread answers that quote documents without upload markers", async () => {
    let session = appendMsg(
      createSession({
        title: "Local-only leak test",
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
      }),
      "operator",
      "Summarize the contract."
    );
    session = appendMsg(session, "agent", `The payment term is ${UNIQUE}.`);
    session = { ...session, localOnly: true };
    const view = toAgentChatGuestView(session, new Date().toISOString(), LOCAL_ONLY_DOCUMENT_POLICY);
    expect(JSON.stringify(view)).not.toContain(UNIQUE);
    expect(view.messages[1]?.text).toContain("local-only document text omitted");
  });

  it("keeps unlabeled local-only quotes out of guest link reads after link creation", async () => {
    const orgId = "org_live";
    const seeded = await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          let session = appendMsg(
            createSession({
              title: "Legacy guest link",
              codingAgent: null,
              providerId: "local",
              providerLabel: "Local model",
              modelId: "llama",
            }),
            "operator",
            "Summarize the contract."
          );
          const updated = { sessions: replaceAgentChatSession(sessions, session), result: session };
          return updated;
        },
      })
    );
    const link = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId,
        sessionId: seeded.id,
        actorUserId: "user_1",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => {
          const current = sessions.find((row) => row.id === seeded.id);
          if (!current) {
            return { sessions, result: null };
          }
          let session = appendMsg(current, "agent", `Quoted answer: ${UNIQUE}`);
          session = { ...session, localOnly: true };
          return { sessions: replaceAgentChatSession(sessions, session), result: session };
        },
      })
    );
    const exit = await Effect.runPromiseExit(
      readAgentChatGuestViewEffect({ orgId, token: link.token, env })
    );
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(String(exit.cause)).toMatch(/local-only/i);
      expect(String(exit.cause)).not.toContain(UNIQUE);
    }
  });

  it("never sends unlabeled local-only quotes in park push bodies", async () => {
    const withLocalOnly = appendMsg(
      createSession({
        title: "Park local-only",
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
      }),
      "agent",
      `Quoted answer: ${UNIQUE}`
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, { ...withLocalOnly, localOnly: true }),
          result: withLocalOnly,
        }),
      })
    );
    const messages = buildAgentChatParkPushMessages({
      tokens: ["ExponentPushToken[test]"],
      sessionId: withLocalOnly.id,
      permissionId: "perm_local",
      prompt: `Allow updating the contract clause ${UNIQUE}`,
      apiBase: "https://cloud.ontologiql.com",
      policy: LOCAL_ONLY_DOCUMENT_POLICY,
      threadLocalOnly: true,
    });
    expect(JSON.stringify(messages)).not.toContain(UNIQUE);
    expect(messages[0]?.body).toContain("local-only document text omitted");
  });

  it("posts sanitized local-only park prompts to Expo", async () => {
    await Effect.runPromise(
      registerManagedPushDeviceEffect({
        orgId: "org_live",
        env,
        token: "ExponentPushToken[t24b_local]",
        platform: "ios",
        label: "Phone",
        userId: "user_1",
      })
    );
    const session = appendMsg(
      createSession({
        title: "Park notify",
        codingAgent: null,
        providerId: "local",
        providerLabel: "Local model",
        modelId: "llama",
      }),
      "agent",
      UNIQUE
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, { ...session, localOnly: true }),
          result: session,
        }),
      })
    );
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    await Effect.runPromise(
      notifyAgentChatParkedEffect({
        orgId: "org_live",
        sessionId: session.id,
        permissionId: "perm_notify",
        prompt: `Approve this change: ${UNIQUE}`,
        env,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      })
    );
    const [, init] = fetchImpl.mock.calls[0]!;
    expect(String((init as RequestInit).body)).not.toContain(UNIQUE);
  });

  it("keeps withheld text out of an end-to-end guest link read", async () => {
    const withDoc = appendMsg(
      createSession({
        title: "Share test",
        codingAgent: "Claude Code",
        providerId: "claude",
        providerLabel: "Claude",
        modelId: "Agent default",
      }),
      "operator",
      `Summarize Memory/uploads/contract.md source:untrusted-upload ${UNIQUE}`
    );
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: "org_live",
        env,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, withDoc),
          result: withDoc,
        }),
      })
    );
    const link = await Effect.runPromise(
      createAgentChatGuestLinkEffect({
        orgId: "org_live",
        sessionId: withDoc.id,
        actorUserId: "user_1",
        actor: "member@example.com",
        ttlMs: 60 * 60 * 1000,
        env,
      })
    );
    const view = await Effect.runPromise(
      readAgentChatGuestViewEffect({ orgId: "org_live", token: link.token, env })
    );
    expect(JSON.stringify(view)).not.toContain(UNIQUE);
  });
});