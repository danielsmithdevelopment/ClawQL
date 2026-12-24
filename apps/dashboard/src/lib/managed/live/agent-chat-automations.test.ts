import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  acceptAgentChatWebhookEffect,
  AgentChatWebhookAuthError,
  createAgentChatAutomationEffect,
  listAgentChatAutomationsEffect,
  stopAgentChatAutomationTickerForTests,
  tickAgentChatAutomationsEffect,
} from "./agent-chat-automations";
import { addAgentChatRegisteredRepositoryEffect } from "./agent-chat-repository-registry";
import { getAgentChatSessionEffect, listAgentChatSessionsEffect } from "./agent-session-journal";

const ORG = "org_automations";

describe("agent chat automations", () => {
  const cleanups: string[] = [];

  afterEach(async () => {
    stopAgentChatAutomationTickerForTests();
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function setup(): Promise<{
    home: string;
    env: NodeJS.ProcessEnv;
    repositoryId: string;
  }> {
    const home = await mkdtemp(join(tmpdir(), "clawql-agent-auto-"));
    cleanups.push(home);
    const emptyBin = join(home, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    process.env.CLAWQL_E2E_HARNESS = "1";
    if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_MANAGED_DATA_SOURCE: "live",
      CLAWQL_CONSOLE_SURFACE: "managed",
      PATH: emptyBin,
      CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: "http://127.0.0.1:9",
      CLAWQL_AGENT_CHAT_AUTOMATION_TICKER: "0",
      CLAWQL_E2E_HARNESS: "1",
      NODE_ENV: process.env.NODE_ENV === "production" ? "test" : process.env.NODE_ENV || "test",
    };
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: ORG,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "admin@example.test",
        env,
      })
    );
    return { home, env, repositoryId: registered.id };
  }

  it("lists nothing for a new org", async () => {
    const { env } = await setup();
    const listed = await Effect.runPromise(listAgentChatAutomationsEffect({ orgId: ORG, env }));
    expect(listed.automations).toEqual([]);
    expect(listed.triggers).toEqual([]);
    const sessions = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: ORG, env }));
    expect(sessions).toEqual([]);
  });

  it("refuses a missing or wrong webhook token", async () => {
    const { env, repositoryId } = await setup();
    const created = await Effect.runPromise(
      createAgentChatAutomationEffect({
        orgId: ORG,
        actor: "admin@example.test",
        kind: "webhook",
        name: "Inbound review",
        repositoryId,
        providerId: "cursor",
        modelId: "Agent default",
        prompt: "Review the inbound event",
        env,
      })
    );
    expect(created.webhookToken).toMatch(/^[a-f0-9]{64}$/);

    await expect(
      Effect.runPromise(
        acceptAgentChatWebhookEffect({
          automationId: created.id,
          token: "",
          env,
        })
      )
    ).rejects.toBeInstanceOf(AgentChatWebhookAuthError);

    await expect(
      Effect.runPromise(
        acceptAgentChatWebhookEffect({
          automationId: created.id,
          token: "ab".repeat(32),
          env,
        })
      )
    ).rejects.toThrow(/wrong|missing/i);

    const listed = await Effect.runPromise(listAgentChatAutomationsEffect({ orgId: ORG, env }));
    expect(listed.triggers).toEqual([]);
    const sessions = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: ORG, env }));
    expect(sessions).toEqual([]);
  });

  it("journals a valid webhook and records a turn attempt", async () => {
    const { env, repositoryId } = await setup();
    const created = await Effect.runPromise(
      createAgentChatAutomationEffect({
        orgId: ORG,
        actor: "admin@example.test",
        kind: "webhook",
        repositoryId,
        providerId: "cursor",
        modelId: "Agent default",
        prompt: "Handle the webhook payload",
        env,
      })
    );
    const trigger = await Effect.runPromise(
      acceptAgentChatWebhookEffect({
        automationId: created.id,
        token: created.webhookToken,
        env,
      })
    );
    expect(trigger.source).toBe("webhook");
    expect(trigger.sessionId).toBeTruthy();
    expect(trigger.status === "started" || trigger.status === "blocked").toBe(true);

    const listed = await Effect.runPromise(listAgentChatAutomationsEffect({ orgId: ORG, env }));
    expect(listed.triggers).toHaveLength(1);
    expect(listed.triggers[0]?.id).toBe(trigger.id);

    const session = await Effect.runPromise(
      getAgentChatSessionEffect({ id: trigger.sessionId!, orgId: ORG, env })
    );
    expect(session).toBeTruthy();
    expect(session?.messages.some((message) => message.role === "operator")).toBe(true);
    expect(session?.messages.some((message) => message.role === "agent")).toBe(
      trigger.status === "started"
    );
    if (trigger.status === "blocked") {
      expect(session?.status).toBe("blocked");
      expect(session?.reason).toBeTruthy();
      expect(trigger.reason).toBe(session?.reason);
    }
  });

  it("fires a due schedule on tick and records a turn attempt", async () => {
    const { env, repositoryId } = await setup();
    const createdAt = new Date("2026-12-19T12:00:00.000Z");
    const created = await Effect.runPromise(
      createAgentChatAutomationEffect({
        orgId: ORG,
        actor: "admin@example.test",
        kind: "schedule",
        repositoryId,
        providerId: "cursor",
        modelId: "Agent default",
        prompt: "Run the scheduled check",
        intervalMs: 60_000,
        now: createdAt,
        env,
      })
    );
    expect(created.nextRunAt).toBe("2026-12-19T12:01:00.000Z");

    const early = await Effect.runPromise(
      tickAgentChatAutomationsEffect({
        orgId: ORG,
        now: new Date("2026-12-19T12:00:30.000Z"),
        env,
      })
    );
    expect(early).toEqual([]);

    const fired = await Effect.runPromise(
      tickAgentChatAutomationsEffect({
        orgId: ORG,
        now: new Date("2026-12-19T12:01:00.000Z"),
        env,
      })
    );
    expect(fired).toHaveLength(1);
    const trigger = fired[0]!;
    expect(trigger.source).toBe("schedule");
    expect(trigger.sessionId).toBeTruthy();
    expect(trigger.status === "started" || trigger.status === "blocked").toBe(true);

    const session = await Effect.runPromise(
      getAgentChatSessionEffect({ id: trigger.sessionId!, orgId: ORG, env })
    );
    expect(session?.messages.some((message) => message.role === "operator")).toBe(true);
    if (trigger.status === "blocked") {
      expect(session?.reason).toBeTruthy();
      expect(session?.messages.some((message) => message.role === "agent")).toBe(false);
    }

    const listed = await Effect.runPromise(listAgentChatAutomationsEffect({ orgId: ORG, env }));
    expect(listed.automations[0]?.lastFiredAt).toBe("2026-12-19T12:01:00.000Z");
    expect(listed.automations[0]?.nextRunAt).toBe("2026-12-19T12:02:00.000Z");
  });
});
