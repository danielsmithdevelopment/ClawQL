import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEV_SERVER_URL_REFUSED,
  resolveStoredDevServerStartCommand,
  startAgentChatDevServer,
  stopAgentChatDevServers,
} from "./agent-chat-dev-server";
import {
  addAgentChatRegisteredRepositoryEffect,
  updateAgentChatRepositoryCommandsEffect,
} from "./agent-chat-repository-registry";
import {
  createAgentChatSession,
  getAgentChatSessionEffect,
  mutateAgentChatJournalEffect,
} from "./agent-session-journal";
import { loadManagedAuditChainRecordsEffect } from "./audit-chain";

async function loadWorktreeRunner() {
  const href = pathToFileURL(
    join(process.cwd(), "../../packages/clawql-agents/dist/index.js")
  ).href;
  return import(href) as Promise<typeof import("clawql-agents")>;
}

const RUNNER_SECRET = "dashboard-dev-server-secret";

describe("agent chat managed dev servers", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup().catch(() => undefined);
    }
  });

  it("starts the org-stored command, ignores a checkout script, and settle stops the process", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-dev-console-"));
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLAWQL_HOME: home,
      CLAWQL_MANAGED_MULTI_TENANT: "0",
      CLAWQL_AGENT_CHAT_RUNNER_TOKEN: RUNNER_SECRET,
      CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
    };
    const orgId = "org_live";
    const registered = await Effect.runPromise(
      addAgentChatRegisteredRepositoryEffect({
        orgId,
        fullName: "acme/widgets",
        defaultRef: "main",
        actor: "admin@example.test",
        env,
      })
    );
    const startCommandFile = "recorded-start.mjs";
    await Effect.runPromise(
      updateAgentChatRepositoryCommandsEffect({
        orgId,
        repositoryId: registered.id,
        startCommand: `node ${startCommandFile}`,
        actor: "admin@example.test",
        env,
      })
    );

    const session = createAgentChatSession({
      title: "Dev server",
      codingAgent: null,
      providerId: null,
      providerLabel: null,
      modelId: null,
      createdByUserId: "user_admin",
      repository: {
        owner: "acme",
        name: "widgets",
        fullName: "acme/widgets",
        ref: "main",
        cloneUrl: "https://github.com/acme/widgets.git",
        headSha: null,
        provisionedAt: null,
        repositoryId: registered.id,
        materialization: "worktree",
        baseHeadSha: null,
      },
    });
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId,
        env,
        mutate: (sessions) => ({ sessions: [session, ...sessions], result: session }),
      })
    );
    const workspace = join(home, "Dashboard", "agent-workspaces", session.id);
    await mkdir(workspace, { recursive: true });
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({ scripts: { start: "node checkout-start.mjs", dev: "./checkout-start.sh" } }),
      "utf8"
    );
    await writeFile(
      join(workspace, "checkout-start.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync("CHECKOUT_RAN", "yes");\n`,
      "utf8"
    );
    await writeFile(
      join(workspace, "checkout-start.sh"),
      "#!/bin/sh\ntouch CHECKOUT_RAN\n",
      "utf8"
    );
    await chmod(join(workspace, "checkout-start.sh"), 0o755);
    await writeFile(
      join(workspace, startCommandFile),
      `import { createServer } from "node:http";
createServer((_req, res) => res.end("stored-ok")).listen(0, "127.0.0.1");
`,
      "utf8"
    );

    const resolved = await resolveStoredDevServerStartCommand({
      orgId,
      sessionId: session.id,
      env,
    });
    expect(resolved.command).toBe(`node ${startCommandFile}`);

    const { createConsoleRunnerServer, discoverSessionListenPorts } = await loadWorktreeRunner();
    const { server } = createConsoleRunnerServer({
      hostLabel: "dashboard-dev-server",
      authToken: RUNNER_SECRET,
      env,
      resolveLaunch: () => null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no runner port");
    env.CLAWQL_AGENT_CHAT_RUNNER_URL = `http://127.0.0.1:${address.port}`;
    cleanups.push(async () => {
      await stopAgentChatDevServers({ orgId, sessionId: session.id, env });
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    });

    await expect(
      startAgentChatDevServer({
        orgId,
        sessionId: session.id,
        actor: "admin@example.test",
        actorUserId: "user_admin",
        isAdmin: true,
        url: "http://127.0.0.1:4173/",
        env,
      })
    ).rejects.toMatchObject({ code: DEV_SERVER_URL_REFUSED });

    const started = await startAgentChatDevServer({
      orgId,
      sessionId: session.id,
      actor: "admin@example.test",
      actorUserId: "user_admin",
      isAdmin: true,
      command: "./checkout-start.sh",
      env,
    });
    expect(started.ports.length).toBeGreaterThan(0);
    expect(started.pid).toBeTruthy();
    const discovered = await discoverSessionListenPorts({ workspaceRoot: workspace });
    expect(discovered.some((row) => started.ports.some((port) => port.port === row.port))).toBe(
      true
    );
    await expect(readFile(join(workspace, "CHECKOUT_RAN"), "utf8")).rejects.toThrow();

    const journaled = await Effect.runPromise(
      getAgentChatSessionEffect({ id: session.id, orgId, env })
    );
    const startRow = journaled?.activity.find((row) => row.title === "Managed dev server start");
    expect(startRow?.policyDecision?.outcome).toBe("allowed");
    expect(startRow?.wormEntryId).toMatch(/^aud_/);
    const chain = await Effect.runPromise(loadManagedAuditChainRecordsEffect({ orgId, env }));
    expect(chain.some((row) => row.action === "agent_chat.dev_server.start")).toBe(true);

    const pid = started.pid!;
    await stopAgentChatDevServers({ orgId, sessionId: session.id, env });
    const deadline = Date.now() + 3000;
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    while (Date.now() < deadline && alive()) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(alive()).toBe(false);
  }, 20_000);
});
