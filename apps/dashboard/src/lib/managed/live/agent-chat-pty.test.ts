import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsoleRunnerServer } from "clawql-agents";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  attachAgentChatTerminal,
  createAgentChatTerminal,
  decideAgentChatTerminal,
  readAgentChatTerminalScrollback,
  readAgentChatTerminalStatus,
  resetAgentChatTerminalApprovals,
  writeAgentChatTerminalInput,
} from "./agent-chat-pty";
import { loadManagedAuditChainRecordsEffect } from "./audit-chain";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";

const SIGNING = "test-mcp-oauth-signing-secret-32b!!";

afterEach(() => {
  resetAgentChatTerminalApprovals();
});

async function seedSession(env: NodeJS.ProcessEnv) {
  const session = createAgentChatSession({
    title: "PTY",
    codingAgent: null,
    providerId: null,
    providerLabel: null,
    modelId: null,
    createdByUserId: "user_admin",
  });
  await Effect.runPromise(
    mutateAgentChatJournalEffect({
      orgId: "org_live",
      env,
      mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
    })
  );
  return session;
}

describe("agent chat runner PTY", () => {
  it("says the terminal is unavailable when the runner is unreachable", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-pty-down-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "1",
    };
    const session = await seedSession(env);
    const status = await readAgentChatTerminalStatus({
      orgId: "org_live",
      sessionId: session.id,
      actorUserId: "user_admin",
      isAdmin: true,
      env,
    });
    expect(status.available).toBe(false);
    expect(status.reason).toMatch(/terminal is unavailable/i);
    await expect(
      createAgentChatTerminal({
        orgId: "org_live",
        sessionId: session.id,
        actorUserId: "user_admin",
        isAdmin: true,
        env,
      })
    ).rejects.toThrow(/unavailable|Approval is required/i);
  });

  it("starts a PTY, writes a command, and reads the output after approval", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-pty-live-"));
    const { server } = createConsoleRunnerServer({
      hostLabel: "pty-dashboard-test",
      authToken: "runner-pty-secret",
      env: {
        CLAWQL_HOME: home,
        CLAWQL_MANAGED_MULTI_TENANT: "0",
        CLAWQL_MCP_OAUTH_SIGNING_SECRET: SIGNING,
      },
      resolveLaunch: () => null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_AGENT_CHAT_RUNNER_URL: `http://127.0.0.1:${address.port}`,
      CLAWQL_AGENT_CHAT_RUNNER_TOKEN: "runner-pty-secret",
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: SIGNING,
      CLAWQL_AGENT_CHAT_RUNNER_DISABLED: "",
    };
    const session = await seedSession(env);
    try {
      const before = await readAgentChatTerminalStatus({
        orgId: "org_live",
        sessionId: session.id,
        actorUserId: "user_admin",
        isAdmin: true,
        env,
      });
      expect(before.available).toBe(true);
      expect(before.approval).toBe("required");
      await expect(
        createAgentChatTerminal({
          orgId: "org_live",
          sessionId: session.id,
          actorUserId: "user_admin",
          isAdmin: true,
          env,
        })
      ).rejects.toThrow(/Approval is required/);

      await decideAgentChatTerminal({
        orgId: "org_live",
        sessionId: session.id,
        actorUserId: "user_admin",
        isAdmin: true,
        decision: "allow-once",
        env,
      });
      const created = await attachAgentChatTerminal({
        orgId: "org_live",
        sessionId: session.id,
        actorUserId: "user_admin",
        isAdmin: true,
        env,
      });
      expect(created.alive).toBe(true);
      expect(created.cwd).toContain(session.id);
      await expect(
        attachAgentChatTerminal({
          orgId: "org_live",
          sessionId: session.id,
          actorUserId: "user_other_admin",
          isAdmin: true,
          env,
        })
      ).rejects.toThrow(/Approval is required/);
      const journaled = await Effect.runPromise(
        getAgentChatSessionEffect({ id: session.id, orgId: "org_live", env })
      );
      const startRow = journaled?.activity.find((row) => row.title === "Terminal session starting");
      expect(startRow?.wormEntryId).toBeTruthy();
      const audit = await Effect.runPromise(
        loadManagedAuditChainRecordsEffect({ orgId: "org_live", env })
      );
      expect(audit.some((row) => row.action === "agent_chat.terminal_decision")).toBe(true);
      expect(
        audit.some(
          (row) =>
            row.action === "agent_chat.terminal" &&
            row.outcome.includes(`session ${session.id}`) &&
            row.id === startRow?.wormEntryId
        )
      ).toBe(true);

      await writeAgentChatTerminalInput({
        orgId: "org_live",
        sessionId: session.id,
        actorUserId: "user_admin",
        isAdmin: true,
        data: "printf 'pty-console-ok\\n'\n",
        env,
      });

      let output = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !output.includes("pty-console-ok")) {
        const snap = await readAgentChatTerminalScrollback({
          orgId: "org_live",
          sessionId: session.id,
          actorUserId: "user_admin",
          isAdmin: true,
          env,
        });
        output = snap.scrollback;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(output).toContain("pty-console-ok");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
