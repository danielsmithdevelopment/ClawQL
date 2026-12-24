import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { GET, POST } from "@/app/api/agent-chat/hooks/[automationId]/route";
import { createAgentChatAutomationEffect } from "@/lib/managed/live/agent-chat-automations";
import { addAgentChatRegisteredRepositoryEffect } from "@/lib/managed/live/agent-chat-repository-registry";
import { listAgentChatSessionsEffect } from "@/lib/managed/live/agent-session-journal";
import {
  HOSTED_EXECUTION_BLOCKED_CODE,
  HOSTED_EXECUTION_BLOCKED_MESSAGE,
} from "@/lib/managed/live/hosted-execution-guard";

const ORG = "org_hook_http";

describe("agent chat webhook HTTP", () => {
  const cleanups: string[] = [];
  const prev: Record<string, string | undefined> = {};
  const keys = [
    "CLAWQL_HOME",
    "CLAWQL_MANAGED_MULTI_TENANT",
    "CLAWQL_CONSOLE_SURFACE",
    "CLAWQL_AGENT_CHAT_LOCAL_BASE_URL",
    "PATH",
    "CLAWQL_E2E_HARNESS",
    "NODE_ENV",
  ] as const;

  afterEach(async () => {
    for (const key of keys) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
    for (const path of cleanups.splice(0)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("refuses a missing or wrong webhook token over HTTP", async () => {
    for (const key of keys) prev[key] = process.env[key];
    const home = await mkdtemp(join(tmpdir(), "clawql-hook-http-"));
    cleanups.push(home);
    const emptyBin = join(home, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    process.env.CLAWQL_HOME = home;
    process.env.CLAWQL_MANAGED_MULTI_TENANT = "1";
    process.env.CLAWQL_CONSOLE_SURFACE = "managed";
    process.env.CLAWQL_AGENT_CHAT_LOCAL_BASE_URL = "http://127.0.0.1:9";
    process.env.PATH = emptyBin;
    process.env.CLAWQL_E2E_HARNESS = "1";
    if (process.env.NODE_ENV === "production") process.env.NODE_ENV = "test";

    const env = process.env;
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId: ORG,
        fullName: "acme/widgets",
        actor: "admin@example.test",
        env,
      })
    );
    const created = await Effect.runPromise(
      createAgentChatAutomationEffect({
        orgId: ORG,
        actor: "admin@example.test",
        kind: "webhook",
        repositoryId: registered.id,
        providerId: "cursor",
        modelId: "Agent default",
        prompt: "Handle the webhook",
        env,
      })
    );

    const missing = await POST(new Request(`http://127.0.0.1/api/agent-chat/hooks/${created.id}`), {
      params: Promise.resolve({ automationId: created.id }),
    });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "Webhook token missing or wrong" });

    const wrong = await GET(
      new Request(`http://127.0.0.1/api/agent-chat/hooks/${created.id}?token=${"cd".repeat(32)}`),
      { params: Promise.resolve({ automationId: created.id }) }
    );
    expect(wrong.status).toBe(401);

    const sessions = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: ORG, env }));
    expect(sessions).toEqual([]);

    const ok = await POST(
      new Request(
        `http://127.0.0.1/api/agent-chat/hooks/${created.id}?token=${created.webhookToken}`,
        { method: "POST" }
      ),
      { params: Promise.resolve({ automationId: created.id }) }
    );
    expect(ok.status).toBe(409);
    expect(await ok.json()).toEqual({
      error: HOSTED_EXECUTION_BLOCKED_MESSAGE,
      code: HOSTED_EXECUTION_BLOCKED_CODE,
    });
    const after = await Effect.runPromise(listAgentChatSessionsEffect({ orgId: ORG, env }));
    expect(after).toEqual([]);
  });
});
