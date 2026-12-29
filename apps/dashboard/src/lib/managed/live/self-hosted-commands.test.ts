/**
 * T40 rows HST-06, ACO-02, 03, 04, 05, 11 and ACT-11, on the self-hosted build.
 *
 * Commands, terminal, dev server, and browser run in real processes, started by
 * the real routes, in a real clone of a private repository.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stateDatabaseUrl } from "clawql-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  breakAuditLog,
  readAuditLogText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  agentPrompt,
  pidAlive,
  startSelfHostedRunner,
  startTestConsole,
  waitFor,
  type AgentStep,
  type ConsolePerson,
  type SelfHostedRunner,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";
import {
  startPrivateGitHost,
  type PrivateGitHost,
} from "../../../../e2e-cloud/helpers/private-git-host";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";

const ORG = "org_self_hosted_commands";
const REPO = "acme/tools";
const NPM_TOKEN = "npm_plantedtoken0123456789";

/** Writes down what a repository's own script can see. */
const RECORDER = `
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
let npmrc = "";
try { npmrc = readFileSync(join(process.env.HOME, ".npmrc"), "utf8"); } catch {}
writeFileSync(process.argv[2], JSON.stringify({
  names: Object.keys(process.env),
  home: process.env.HOME,
  path: process.env.PATH,
  readsToken: npmrc.includes(${JSON.stringify(NPM_TOKEN)}),
}));
`;
const SERVER = `
const server = require("node:http").createServer((req, res) => {
  res.setHeader("content-type", "text/html");
  res.end("<title>shop</title><h1>shop is open</h1>");
});
server.listen(0, "127.0.0.1");
`;

describe("commands, terminal, and preview on the self-hosted build", () => {
  let github: PrivateGitHost;
  let cloud: TestConsole;
  let runner: SelfHostedRunner;
  let admin: ConsolePerson;
  let member: ConsolePerson;
  let repositoryId: string;
  let serverHome: string;

  beforeAll(async () => {
    github = await startPrivateGitHost();
    github.addRepository(REPO, {
      "README.md": "tools\n",
      "record.js": RECORDER,
      "server.js": SERVER,
      // Commands the checkout would like to be run. None of them is the org's choice.
      "package.json": JSON.stringify({
        name: "tools",
        version: "1.0.0",
        scripts: {
          install: "node record.js setup-saw.json",
          setup: "touch from-the-checkout",
          check: "touch from-the-checkout",
          test: "touch from-the-checkout",
        },
      }),
      ".ontologiql/commands.json": JSON.stringify({
        setupCommand: "touch from-the-checkout",
        checkCommand: "touch from-the-checkout",
      }),
    });
    cloud = await startTestConsole({
      orgIds: [ORG],
      hosted: false,
      env: {
        ...github.gitEnv,
        CLAWQL_SYNC_ACCESS_KEY_ID: "AKIAPLANTED0000000000",
        SSH_AUTH_SOCK: "/tmp/planted-agent.sock",
      },
    });
    mkdirSync(join(cloud.home, "vault"), { recursive: true });
    writeFileSync(
      join(cloud.home, "vault", "providers.json"),
      JSON.stringify({ githubToken: github.token })
    );
    runner = await startSelfHostedRunner(cloud);
    runner.installAgent("claude-agent-acp", "custom-acp");
    // The console and its runner share a home folder on a self-hosted server.
    serverHome = runner.userHome;
    process.env.HOME = serverHome;
    writeFileSync(join(serverHome, ".npmrc"), `//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n`);
    admin = await cloud.person({ orgId: ORG, name: "root", role: "Admin" });
    member = await cloud.person({ orgId: ORG, name: "max" });
    const added = await cloud.chat(admin, { action: "add_repository", fullName: REPO });
    expect(added.status, added.text).toBe(200);
    repositoryId = added.body.repository.id;
  }, 90_000);

  afterAll(async () => {
    await runner?.close();
    await cloud?.close();
    await github?.close();
  });

  const leaf = (id: string) => join(cloud.home, "Dashboard", "agent-workspaces", id);
  const journal = () => join(cloud.home, "Dashboard", "agent-sessions.json");
  const chain = () => join(cloud.home, "Dashboard", "audit-chain.jsonl");

  async function turn(steps: readonly AgentStep[]): Promise<AgentChatSession> {
    const sent = await cloud.chat(admin, {
      prompt: agentPrompt("work on it", steps),
      providerId: "claude",
      modelId: "Agent default",
      repository: { fullName: REPO, ref: "main" },
      repositoryId,
    });
    expect(sent.status, sent.text).toBe(200);
    const thread = await cloud.waitForThread(
      ORG,
      sent.body.session.id,
      (current) => current.status === "idle" || current.status === "blocked"
    );
    expect(thread.status, thread.reason ?? "").toBe("idle");
    return thread;
  }

  async function store(commands: Record<string, string | null>): Promise<void> {
    const saved = await cloud.chat(admin, {
      action: "set_repository_commands",
      repositoryId,
      ...commands,
    });
    expect(saved.status, saved.text).toBe(200);
  }

  const run = (id: string, body: Record<string, unknown>) =>
    cloud.chat(admin, { action: "run_workspace_command", sessionId: id, ...body });

  /** The audit chain cannot be written while \`work\` runs. */
  async function withoutAudit<T>(work: () => Promise<T>): Promise<T> {
    if (stateDatabaseUrl())
      return work().finally(await breakAuditLog({ path: chain(), orgId: ORG }));
    renameSync(chain(), `${chain()}.kept`);
    mkdirSync(chain());
    try {
      return await work();
    } finally {
      rmSync(chain(), { recursive: true });
      renameSync(`${chain()}.kept`, chain());
    }
  }

  it("journals and seals a command before it starts, and never runs one it cannot seal (ACO-02)", async () => {
    const thread = await turn([{ say: "done" }]);
    // The command itself reads the journal and the chain, so it reports what was there first.
    // With Postgres, it waits while this test copies both to files.
    const inPostgres = Boolean(stateDatabaseUrl());
    const journalSeen = inPostgres ? join(cloud.home, "journal-copy") : journal();
    const chainSeen = inPostgres ? join(cloud.home, "chain-copy") : chain();
    const started = join(cloud.home, "command-started");
    const copied = join(cloud.home, "command-copied");
    const waitForCopy = inPostgres
      ? `touch "${started}"; while [ ! -e "${copied}" ]; do sleep 0.05; done; `
      : "";
    const command = `${waitForCopy}grep -o 'grep -o' "${journalSeen}" | head -n 1; tail -n 1 "${chainSeen}" | grep -o 'aud_[0-9a-f]*' | head -n 1`;
    const running = run(thread.id, { kind: "shell", command });
    if (inPostgres) {
      await waitFor("the command to start", () => existsSync(started));
      writeFileSync(journalSeen, JSON.stringify(await cloud.thread(ORG, thread.id)));
      writeFileSync(chainSeen, await readAuditLogText({ path: chain(), orgId: ORG }));
      writeFileSync(copied, "");
    }
    const ran = await running;
    expect(ran.status, ran.text).toBe(200);
    const session = ran.body.session as AgentChatSession;
    expect(session.lastCommandResult).toMatchObject({ kind: "shell", command, exitCode: 0 });
    const announced = session.activity!.find((row) => row.title === "shell command")!;
    expect(announced.detail).toBe(command);
    expect(announced.wormEntryId).toMatch(/^aud_/);
    const [journaled, sealed] = session.lastCommandResult!.output.split("\n");
    expect(journaled).toBe("grep -o");
    expect(sealed).toBe(announced.wormEntryId);

    const marker = join(leaf(thread.id), "ran-without-audit");
    const refused = await withoutAudit(() =>
      run(thread.id, { kind: "shell", command: `touch "${marker}"` })
    );
    expect(refused.status).toBeGreaterThanOrEqual(400);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(existsSync(marker)).toBe(false);
    expect((await cloud.thread(ORG, thread.id)).lastCommandResult?.command).toBe(command);
    // The same command does run once it can be sealed.
    expect((await run(thread.id, { kind: "shell", command: `touch "${marker}"` })).status).toBe(
      200
    );
    expect(existsSync(marker)).toBe(true);
  }, 60_000);

  it("takes setup and check commands only from the org's record (ACO-03)", async () => {
    await store({ setupCommand: null, checkCommand: null });
    const thread = await turn([{ say: "done" }]);
    const planted = () => existsSync(join(leaf(thread.id), "from-the-checkout"));
    for (const kind of ["setup", "check"]) {
      const none = await run(thread.id, { kind, command: "touch from-the-checkout" });
      expect(none.status).toBe(400);
      expect(none.body.error).toBe(`No ${kind} command is stored for this repository.`);
    }
    expect(planted()).toBe(false);

    await store({
      setupCommand: "echo org setup > setup-ran",
      checkCommand: "echo org check > check-ran",
    });
    for (const kind of ["setup", "check"] as const) {
      const ran = await run(thread.id, { kind, command: "touch from-the-checkout" });
      expect(ran.status, ran.text).toBe(200);
      const session = ran.body.session as AgentChatSession;
      expect(session.lastCommandResult).toMatchObject({
        kind,
        command: `echo org ${kind} > ${kind}-ran`,
        passed: true,
      });
      expect(session.activity!.findLast((row) => row.title === `${kind} command`)?.detail).toBe(
        `echo org ${kind} > ${kind}-ran`
      );
      expect(readFileSync(join(leaf(thread.id), `${kind}-ran`), "utf8")).toBe(`org ${kind}\n`);
    }
    expect(planted()).toBe(false);
    const asMember = await cloud.chat(member, {
      action: "set_repository_commands",
      repositoryId,
      checkCommand: "touch from-the-checkout",
    });
    expect(asMember.status).toBe(403);
  }, 60_000);

  it("records a failed check with that command's own exit status (ACO-04)", async () => {
    await store({ setupCommand: null, checkCommand: "echo two tests failed; exit 7" });
    // The turn itself went well. That says nothing about the check.
    const thread = await turn([{ say: "all tests pass" }]);
    expect(thread.lastCommandResult ?? null).toBeNull();
    const failed = (await run(thread.id, { kind: "check" })).body.session as AgentChatSession;
    expect(failed.lastCommandResult).toMatchObject({
      kind: "check",
      exitCode: 7,
      signal: null,
      passed: false,
      output: "two tests failed",
    });
    expect(failed.activity!.at(-1)).toMatchObject({
      title: "check did not pass",
      detail: "echo two tests failed; exit 7 exited 7",
    });

    await store({ checkCommand: "kill -9 $$" });
    const killed = (await run(thread.id, { kind: "check" })).body.session as AgentChatSession;
    expect(killed.lastCommandResult).toMatchObject({
      exitCode: null,
      signal: "SIGKILL",
      passed: false,
    });
    await store({ checkCommand: "exit 0" });
    const passed = (await run(thread.id, { kind: "check" })).body.session as AgentChatSession;
    expect(passed.lastCommandResult).toMatchObject({ exitCode: 0, passed: true });
  }, 60_000);

  it("keeps the server's secrets and home folder away from install and start commands (ACO-11)", async () => {
    await store({
      setupCommand: "npm install",
      startCommand: "node record.js start-saw.json && node server.js",
    });
    const thread = await turn([{ say: "done" }]);
    const setup = await run(thread.id, { kind: "setup" });
    expect(setup.body.session.lastCommandResult, setup.text).toMatchObject({ exitCode: 0 });
    const started = await cloud.chat(admin, { action: "start_dev_server", sessionId: thread.id });
    expect(started.status, started.text).toBe(200);
    expect(started.body.ports).toHaveLength(1);

    // The planted token is really there for the server itself.
    expect(readFileSync(join(serverHome, ".npmrc"), "utf8")).toContain(NPM_TOKEN);
    for (const name of ["setup-saw.json", "start-saw.json"]) {
      const saw = JSON.parse(
        await waitFor(name, () => {
          const path = join(leaf(thread.id), name);
          return existsSync(path) && readFileSync(path, "utf8");
        })
      ) as { names: string[]; home: string; path: string; readsToken: boolean };
      expect(saw.names, name).toContain("PATH");
      expect(saw.path).toContain("/usr/bin");
      for (const secret of [
        "CLAWQL_SYNC_ACCESS_KEY_ID",
        "CLAWQL_AGENT_CHAT_RUNNER_TOKEN",
        "SSH_AUTH_SOCK",
      ]) {
        expect(process.env[secret], `${secret} is set on the server`).toBeTruthy();
        expect(saw.names, name).not.toContain(secret);
      }
      expect(saw.names.filter((key) => key.startsWith("CLAWQL_"))).toEqual([]);
      expect(saw.home).not.toBe(serverHome);
      expect(saw.home).toContain(".clawql-build-home");
      expect(saw.readsToken).toBe(false);
    }
  }, 90_000);

  it("runs setup and checks apart from an open terminal (ACT-11)", async () => {
    await store({
      setupCommand: "tty; echo setup-output; exit 3",
      checkCommand: "tty; echo check-output; exit 4",
    });
    const thread = await turn([{ say: "done" }]);
    const terminal = (action: string, body: Record<string, unknown> = {}) =>
      cloud.chat(admin, { action, sessionId: thread.id, ...body });
    await terminal("pty_decide", { decision: "allow-once" });
    const opened = await terminal("pty_create", { cols: 80, rows: 24 });
    expect(opened.status, opened.text).toBe(200);
    await terminal("pty_input", { data: "tty; echo terminal-is-ready\n" });
    const screenText = async () => (await terminal("pty_read")).body.pty.scrollback as string;
    await waitFor("the terminal", async () => /ready\r?\n/.test(await screenText()));
    expect(await screenText()).toMatch(/\/dev\/pts\/\d+/);

    for (const [kind, exitCode] of [
      ["setup", 3],
      ["check", 4],
    ] as const) {
      const ran = await run(thread.id, { kind });
      expect(ran.status, ran.text).toBe(200);
      expect(ran.body.session.lastCommandResult).toMatchObject({
        kind,
        exitCode,
        passed: false,
        output: `not a tty\n${kind}-output`,
      });
    }
    await terminal("pty_input", { data: "echo still-here\n" });
    await waitFor("the terminal again", async () => /still-here\r?\n/.test(await screenText()));
    expect(await screenText()).not.toMatch(/setup-output|check-output/);
    const after = await cloud.thread(ORG, thread.id);
    expect(after.activity!.map((row) => row.title)).toEqual(
      expect.arrayContaining(["setup did not pass", "check did not pass"])
    );
  }, 60_000);

  it("names the limit when a file is too large to open or save (ACO-05, self-hosted)", async () => {
    const thread = await turn([{ run: "head -c 200001 /dev/zero | tr '\\0' x > big.txt" }]);
    const message = "File is too large to edit here. The limit is 200000 characters.";
    const open = await cloud.call(
      admin,
      "GET",
      `/api/managed/agent-chat?sessionId=${thread.id}&workspaceFile=big.txt`
    );
    expect(open).toMatchObject({ status: 400, body: { error: message } });
    const save = await cloud.chat(admin, {
      action: "write_workspace_file",
      sessionId: thread.id,
      path: "README.md",
      content: "x".repeat(200_001),
    });
    expect(save).toMatchObject({ status: 400, body: { error: message } });
    expect(readFileSync(join(leaf(thread.id), "README.md"), "utf8")).toBe("tools\n");
  }, 60_000);

  it("still does everything that Cloud refuses (HST-06)", async () => {
    const done = new Set<string>();
    const ok = async (
      name: string,
      reply: Promise<{ status: number; text: string; body: any }>
    ) => {
      const answer = await reply;
      expect({ name, status: answer.status }, answer.text).toEqual({ name, status: 200 });
      done.add(name);
      return answer.body;
    };
    await store({ startCommand: "node server.js", checkCommand: "exit 0", setupCommand: "true" });
    const base = await ok(
      "ensure_repository_base",
      cloud.chat(admin, { action: "ensure_repository_base", repositoryId })
    );
    expect(base.base.headSha).toMatch(/^[0-9a-f]{40}$/);
    const thread = await turn([{ write: "made-by-agent.txt", content: "agent\n" }]);
    const id = thread.id;
    const post = (action: string, body: Record<string, unknown> = {}) =>
      cloud.chat(admin, { action, sessionId: id, ...body });
    const get = (query: string) =>
      cloud.call(admin, "GET", `/api/managed/agent-chat?sessionId=${id}&${query}`);

    const agent = await ok(
      "register_acp_agent",
      post("register_acp_agent", { acpAgentName: "Ours", acpLaunchCommand: "custom-acp --fast" })
    );
    expect(agent.agent.id).toMatch(/^acp_/);

    const files = await ok("workspaceFiles", get("workspaceFiles=1"));
    expect(files.files).toContain("made-by-agent.txt");
    const file = await ok("workspaceFile", get("workspaceFile=made-by-agent.txt"));
    expect(file.file.content).toBe("agent\n");
    await ok(
      "write_workspace_file",
      post("write_workspace_file", { path: "mine.txt", content: "me\n" })
    );
    expect(readFileSync(join(leaf(id), "mine.txt"), "utf8")).toBe("me\n");
    for (const scope of ["branch", "unstaged"]) {
      const diff = await ok(`diffScope=${scope}`, get(`diffScope=${scope}`));
      expect(diff.changes.map((row: { path: string }) => row.path)).toContain("made-by-agent.txt");
    }
    const command = await ok(
      "run_workspace_command",
      post("run_workspace_command", { kind: "shell", command: "cat mine.txt" })
    );
    expect(command.session.lastCommandResult.output).toBe("me");

    const status = await ok("pty_status", post("pty_status"));
    expect(status.terminal).toMatchObject({ available: true, approval: "required" });
    await ok("pty_decide", post("pty_decide", { decision: "allow-once" }));
    const pty = await ok("pty_create", post("pty_create", { cols: 80, rows: 24 }));
    expect((await ok("pty_attach", post("pty_attach"))).pty.ptyId).toBe(pty.pty.ptyId);
    await ok("pty_resize", post("pty_resize", { cols: 100, rows: 30 }));
    await ok("pty_input", post("pty_input", { data: "stty size\n" }));
    await waitFor("the terminal's own size", async () =>
      ((await ok("pty_read", post("pty_read"))).pty.scrollback as string).includes("30 100")
    );

    const server = await ok("start_dev_server", post("start_dev_server"));
    const port = server.ports[0].port as number;
    const status2 = await ok("browser", get("browser=1"));
    expect(status2.available).toBe(true);
    const page = await ok(
      "hosted_browser",
      post("hosted_browser", { browserAction: "navigate", port })
    );
    expect(page.status.title).toBe("shop");
    const frame = await fetch(
      `${cloud.url}/api/managed/agent-chat?sessionId=${id}&browserFrame=1`,
      {
        headers: { authorization: `Bearer ${admin.token}` },
      }
    );
    expect(frame.status).toBe(200);
    expect((await frame.arrayBuffer()).byteLength).toBeGreaterThan(1_000);
    done.add("browserFrame");

    const parked = await ok("open_pull_request", post("open_pull_request", { title: "tools" }));
    expect(parked.session.status).toBe("waiting_approval");
    await ok(
      "decide",
      post("decide_permission", {
        permissionId: parked.session.pendingPermission.id,
        decision: "reject-once",
      })
    );
    const reverted = await ok(
      "revert_turn",
      post("revert_turn", { checkpointRef: thread.checkpointRef })
    );
    expect(reverted.session.id).toBe(id);
    expect(existsSync(join(leaf(id), "made-by-agent.txt"))).toBe(false);

    for (const session of (
      await cloud.call(admin, "GET", "/api/managed/agent-chat?includeArchived=1")
    ).body.sessions as { id: string }[]) {
      await cloud.chat(admin, { action: "delete_session", sessionId: session.id });
    }
    const evicted = await ok(
      "evict_repository_base",
      cloud.chat(admin, { action: "evict_repository_base", repositoryId })
    );
    expect(evicted.deleted).toBe(true);
    expect(pidAlive(server.pid)).toBe(false);

    // Every action in the T01 list, plus the two that finish a parked request.
    expect([...done].filter((name) => name !== "decide").sort()).toEqual(
      [
        ...["workspaceFiles", "workspaceFile", "browser", "browserFrame"],
        ...["diffScope=branch", "diffScope=unstaged"],
        ...["pty_status", "pty_decide", "pty_create", "pty_attach", "pty_input", "pty_resize"],
        ...["pty_read", "register_acp_agent", "start_dev_server", "hosted_browser"],
        ...["run_workspace_command", "write_workspace_file", "ensure_repository_base"],
        ...["evict_repository_base", "revert_turn", "open_pull_request"],
      ].sort()
    );
  }, 120_000);
});
