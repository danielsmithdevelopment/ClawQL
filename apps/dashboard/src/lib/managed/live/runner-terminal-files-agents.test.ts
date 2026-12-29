/**
 * T40 rows ACT-03, 04, 05, 07 and 10, and ACO-05, 08, 09 and 12, on Cloud.
 *
 * Everything runs on a paired computer: the real `ontologiql runner` program,
 * real terminals, real files, and one program for each listed agent.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stateDatabaseUrl } from "clawql-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  breakAuditLog,
  readAuditLogText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  startScreenServer,
  type ScreenServer,
} from "../../../../e2e-cloud/helpers/agent-chat-screen";
import {
  agentPrompt,
  connectComputer,
  createTestComputer,
  descendantPids,
  sleep,
  startTestConsole,
  waitFor,
  type AgentStep,
  type ConsolePerson,
  type TestComputer,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";

const ORG = "org_terminal_files";

/** The start command each agent documents for ACP. */
const DOCUMENTED_AGENTS: Readonly<
  Record<string, { readonly binary: string; readonly args: readonly string[] }>
> = {
  claude: { binary: "claude-agent-acp", args: [] },
  codex: { binary: "codex-acp", args: [] },
  cursor: { binary: "agent", args: ["acp"] },
  opencode: { binary: "opencode", args: ["acp"] },
  pi: { binary: "pi-acp", args: [] },
  grok: { binary: "grok", args: ["agent", "stdio"] },
  antigravity: { binary: "agy", args: ["acp"] },
  gemini: { binary: "gemini", args: ["--acp"] },
  kiro: { binary: "kiro-cli", args: ["acp"] },
  copilot: { binary: "copilot", args: ["--acp"] },
  goose: { binary: "goose", args: ["acp"] },
  cline: { binary: "cline", args: ["--acp"] },
  qwen: { binary: "qwen", args: ["--acp"] },
  muse: { binary: "muse", args: ["acp"] },
  fx: { binary: "fx", args: ["acp"] },
  droid: { binary: "droid", args: ["exec", "--output-format", "acp"] },
  hermes: { binary: "hermes-acp", args: [] },
  openclaw: { binary: "openclaw", args: ["acp"] },
};

describe("terminal, files, and agents on a paired computer", () => {
  let cloud: TestConsole;
  let screen: ScreenServer;
  let ana: ConsolePerson;
  let laptop: TestComputer;
  let runnerId: string;
  let projectId: string;

  beforeAll(async () => {
    cloud = await startTestConsole({ orgIds: [ORG] });
    screen = await startScreenServer(cloud);
    ana = await cloud.person({ orgId: ORG, name: "ana" });
    laptop = await createTestComputer(cloud.url);
    laptop.installAgent(...Object.values(DOCUMENTED_AGENTS).map((row) => row.binary), "pi");
    projectId = (await laptop.addProject("shop")).id;
    ({ runnerId } = await connectComputer(cloud, ana, laptop, "ana-laptop"));
  }, 90_000);

  afterAll(async () => {
    await screen?.close();
    await laptop?.close();
    await cloud?.close();
  });

  async function turn(
    steps: readonly AgentStep[],
    providerId = "claude",
    on = { runnerId, projectId: projectId as string | null }
  ): Promise<AgentChatSession> {
    const sent = await cloud.chat(ana, {
      prompt: agentPrompt("hello", steps),
      providerId,
      modelId: "Agent default",
      ...on,
    });
    expect(sent.status, sent.text).toBe(200);
    return cloud.waitForThread(ORG, sent.body.session.id, (thread) => thread.status === "idle");
  }

  const terminal = (id: string, action: string, body: Record<string, unknown> = {}) =>
    cloud.chat(ana, { action, sessionId: id, ...body });
  const printed = async (id: string) =>
    (await terminal(id, "pty_read")).body.pty.scrollback as string;
  const shells = (computer = laptop) =>
    descendantPids(computer.pid!).filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").startsWith("python3");
      } catch {
        return false;
      }
    });
  const chain = () => join(cloud.home, "orgs", ORG, "Dashboard", "audit-chain.jsonl");
  const auditLog = () => ({ path: chain(), orgId: ORG });

  it("journals and seals a terminal before its process starts (ACT-03)", async () => {
    const thread = await turn([{ say: "ready" }]);
    const before = shells();
    await terminal(thread.id, "pty_decide", { decision: "allow-once" });

    // Hold the request on our side: the computer cannot hear it yet.
    laptop.cutNetwork();
    const opening = terminal(thread.id, "pty_create", { cols: 80, rows: 24 });
    const announced = await waitFor("the journal row", async () =>
      (await cloud.thread(ORG, thread.id)).activity?.find(
        (row) => row.title === "Terminal session starting"
      )
    );
    expect(announced.wormEntryId).toMatch(/^aud_/);
    const sealed = (await readAuditLogText(auditLog())).trim().split("\n").at(-1)!;
    expect(JSON.parse(sealed)).toMatchObject({ id: announced.wormEntryId });
    expect(shells()).toEqual(before);

    laptop.restoreNetwork();
    const opened = await opening;
    expect(opened.status, opened.text).toBe(200);
    expect(shells()).toHaveLength(before.length + 1);
    await terminal(thread.id, "pty_close");
  }, 60_000);

  it("starts no terminal when the audit chain cannot be written (ACT-04)", async () => {
    const thread = await turn([{ say: "ready" }]);
    const before = shells();
    const withoutAudit = async <T>(work: () => Promise<T>): Promise<T> => {
      if (stateDatabaseUrl()) return work().finally(await breakAuditLog(auditLog()));
      renameSync(chain(), `${chain()}.kept`);
      mkdirSync(chain());
      try {
        return await work();
      } finally {
        rmSync(chain(), { recursive: true });
        renameSync(`${chain()}.kept`, chain());
      }
    };
    const allow = () => terminal(thread.id, "pty_decide", { decision: "allow-once" });
    const refusedAllow = await withoutAudit(allow);
    expect(refusedAllow.status).toBeGreaterThanOrEqual(400);
    expect((await terminal(thread.id, "pty_status")).body.terminal.approval).toBe("required");

    expect((await allow()).status).toBe(200);
    const refusedOpen = await withoutAudit(async () => {
      const reply = await terminal(thread.id, "pty_create");
      await sleep(1_500);
      return reply;
    });
    expect(refusedOpen.status).toBeGreaterThanOrEqual(400);
    expect(shells()).toEqual(before);
    expect((await cloud.thread(ORG, thread.id)).activity!.map((row) => row.title)).not.toContain(
      "Terminal session starting"
    );
    // The same request works once it can be sealed.
    expect((await terminal(thread.id, "pty_create")).status).toBe(200);
    expect(shells()).toHaveLength(before.length + 1);
    await terminal(thread.id, "pty_close");
  }, 60_000);

  it("asks again for the owner's second thread (ACT-05)", async () => {
    const first = await turn([{ say: "ready" }]);
    const second = await turn([{ say: "ready" }]);
    const before = shells();
    await terminal(first.id, "pty_decide", { decision: "allow-once" });
    expect((await terminal(first.id, "pty_create")).status).toBe(200);

    expect((await terminal(second.id, "pty_status")).body.terminal.approval).toBe("required");
    const refused = await terminal(second.id, "pty_create");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("Approval is required before the terminal starts.");
    expect(shells()).toHaveLength(before.length + 1);

    const page = await screen.open(ana);
    await page.getByTestId(`agent-chat-session-${second.id}`).click();
    await page.getByTestId("agent-chat-pane-terminal").click();
    await page.getByTestId("agent-chat-terminal-allow").waitFor();
    expect(await page.getByTestId("agent-chat-xterm").count()).toBe(0);
    await page.getByTestId("agent-chat-terminal-allow").click();
    await page.getByTestId("agent-chat-xterm").waitFor();
    await waitFor("the second terminal", () => shells().length === before.length + 2);
    await page.context().close();
    for (const thread of [first, second]) await terminal(thread.id, "pty_close");
  }, 60_000);

  it("gives the program in the terminal the new size (ACT-07)", async () => {
    const thread = await turn([{ say: "ready" }]);
    await terminal(thread.id, "pty_decide", { decision: "allow-once" });
    await terminal(thread.id, "pty_create", { cols: 80, rows: 24 });
    await terminal(thread.id, "pty_input", { data: "tty; stty size\n" });
    await waitFor("the first size", async () => (await printed(thread.id)).includes("24 80"));
    expect(await printed(thread.id)).toMatch(/\/dev\/pts\/\d+/);
    expect((await terminal(thread.id, "pty_resize", { cols: 100, rows: 30 })).status).toBe(200);
    await terminal(thread.id, "pty_input", { data: "stty size\n" });
    await waitFor("the new size", async () => (await printed(thread.id)).includes("30 100"));
    await terminal(thread.id, "pty_close");
  }, 60_000);

  it("says what is missing on a computer that cannot run a terminal (ACT-10)", async () => {
    // docs/release/cloud-agent-chat-launch-readiness.md: "The PTY helper needs `python3`."
    const readiness = readFileSync(
      join(process.cwd(), "../../docs/release/cloud-agent-chat-launch-readiness.md"),
      "utf8"
    );
    expect(readiness).toContain("The PTY helper needs `python3`.");
    const old = await createTestComputer(cloud.url);
    try {
      old.uninstall("python3");
      old.installAgent("claude-agent-acp");
      const paired = await connectComputer(cloud, ana, old, "no-python");
      const thread = await turn([{ say: "ready" }], "claude", {
        runnerId: paired.runnerId,
        projectId: null,
      });
      const page = await screen.open(ana);
      await page.getByTestId(`agent-chat-session-${thread.id}`).click();
      await page.getByTestId("agent-chat-pane-terminal").click();
      await page.getByTestId("agent-chat-terminal-allow").click();
      const message =
        "The terminal needs python3, and this computer does not have it. Install it first.";
      await page.getByText(message).first().waitFor();
      await page.context().close();
      const opened = await terminal(thread.id, "pty_create");
      expect(opened).toMatchObject({ status: 400, body: { error: message } });
      expect(shells(old)).toEqual([]);
    } finally {
      await old.close();
    }
  }, 60_000);

  it("lists, opens, and edits files, and refuses to write through or onto a link (ACO-12)", async () => {
    const outside = join(laptop.userHome, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "do not touch\n");
    const thread = await turn([
      { write: "notes/today.txt", content: "one\n" },
      {
        run: `ln -s "${outside}" linked-folder; ln -s "${join(outside, "keep.txt")}" linked-file; ln -s notes/today.txt linked-inside`,
      },
    ]);
    const worktree = laptop.agentLog().findLast((row) => row.type === "started")!.cwd!;
    const get = (query: string) =>
      cloud.call(ana, "GET", `/api/managed/agent-chat?sessionId=${thread.id}&${query}`);
    expect((await get("workspaceFiles=1&dir=notes")).body.files).toContain("notes/today.txt");
    const opened = (await get("workspaceFile=notes/today.txt")).body.file;
    expect(opened.content).toBe("one\n");
    const save = (path: string, content: string, ifMatchContentHash: string) =>
      cloud.chat(ana, {
        action: "write_workspace_file",
        sessionId: thread.id,
        path,
        content,
        ifMatchContentHash,
      });
    const saved = await save("notes/today.txt", "two\n", opened.contentHash);
    expect(saved.status, saved.text).toBe(200);
    expect(readFileSync(join(worktree, "notes/today.txt"), "utf8")).toBe("two\n");
    expect((await get("workspaceFile=notes/today.txt")).body.file.content).toBe("two\n");

    // The right hash, so nothing but the link itself can be the reason.
    const hash = createHash("sha256").update("do not touch\n").digest("hex");
    for (const path of ["linked-folder/keep.txt", "linked-file", "linked-folder/new.txt"]) {
      const refused = await save(path, "overwritten\n", hash);
      expect(refused.status, `${path}: ${refused.text}`).toBe(400);
      expect(refused.body.error).not.toMatch(/changed since/);
    }
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("do not touch\n");
    expect(existsSync(join(outside, "new.txt"))).toBe(false);

    // This link stays in the folder and can be read, so only the write check stops it.
    const inside = (await get("workspaceFile=linked-inside")).body.file;
    expect(inside.content).toBe("two\n");
    const refused = await save("linked-inside", "overwritten\n", inside.contentHash);
    expect(refused.status, refused.text).toBe(400);
    expect(refused.body.error).toMatch(/symbolic link/);
    expect(readFileSync(join(worktree, "notes/today.txt"), "utf8")).toBe("two\n");
  }, 60_000);

  it("names the limit when a file on the computer is too large (ACO-05)", async () => {
    const thread = await turn([
      { run: "head -c 200001 /dev/zero | tr '\\0' x > big.txt; echo small > small.txt" },
    ]);
    const open = await cloud.call(
      ana,
      "GET",
      `/api/managed/agent-chat?sessionId=${thread.id}&workspaceFile=big.txt`
    );
    expect(open.status).toBe(400);
    expect(open.body.error).toMatch(/^File is too large to open here\. The limit is 200000 /);
    const small = await cloud.call(
      ana,
      "GET",
      `/api/managed/agent-chat?sessionId=${thread.id}&workspaceFile=small.txt`
    );
    const save = await cloud.chat(ana, {
      action: "write_workspace_file",
      sessionId: thread.id,
      path: "small.txt",
      content: "x".repeat(200_001),
      ifMatchContentHash: small.body.file.contentHash,
    });
    expect(save).toMatchObject({
      status: 400,
      body: { error: "File is too large to edit here. The limit is 200000 characters." },
    });
    const worktree = laptop.agentLog().findLast((row) => row.type === "started")!.cwd!;
    expect(readFileSync(join(worktree, "small.txt"), "utf8")).toBe("small\n");
  }, 60_000);

  it("starts every listed agent with its documented arguments (ACO-08)", async () => {
    const listed = await cloud.call(ana, "GET", "/api/managed/agent-chat");
    const offered = (listed.body.providers as { id: string; kind: string; available: boolean }[])
      .filter((row) => row.kind === "coding-agent")
      .map((row) => ({ id: row.id, available: row.available }));
    expect(offered.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      Object.keys(DOCUMENTED_AGENTS)
        .sort()
        .map((id) => ({ id, available: true }))
    );
    for (const [id, documented] of Object.entries(DOCUMENTED_AGENTS)) {
      const already = laptop.agentLog().length;
      const thread = await turn([{ say: `hello from ${id}` }], id);
      const rows = laptop.agentLog().slice(already);
      const started = rows.filter((row) => row.type === "started");
      expect(
        started.map((row) => ({ binary: row.agent, args: row.argv })),
        id
      ).toEqual([documented]);
      expect(rows.some((row) => row.type === "session" && row.cwd === started[0]!.cwd)).toBe(true);
      expect(thread.messages.findLast((row) => row.role === "agent")?.text).toBe(
        `hello from ${id}`
      );
    }
  }, 120_000);

  it("offers no reply and downloads nothing for an agent that is not installed (ACO-09)", async () => {
    const bare = await createTestComputer(cloud.url);
    try {
      // npx and npm write down every use, so a download cannot go unseen.
      const downloads = join(bare.root, "downloads.log");
      for (const name of ["npx", "npm"]) {
        writeFileSync(
          join(bare.binDir, name),
          `#!/bin/sh\necho "${name} $*" >> "${downloads}"\nexit 1\n`,
          { mode: 0o755 }
        );
      }
      const paired = await connectComputer(cloud, ana, bare, "bare-computer");
      const page = await screen.open(ana);
      await page.getByTestId("agent-chat-new").click();
      await page.getByTestId("agent-chat-provider").click();
      await page.getByTestId("agent-chat-provider-option-gemini").click();
      await page.getByTestId("agent-chat-computer").selectOption(paired.runnerId);
      const status = page.getByTestId("agent-chat-computer-status");
      await waitFor("the reason", async () => (await status.innerText()) === "Install it first");
      await page.context().close();

      const threads = async () =>
        ((await cloud.call(ana, "GET", "/api/managed/agent-chat")).body.sessions as unknown[])
          .length;
      const before = await threads();
      const sent = await cloud.chat(ana, {
        prompt: "hello",
        providerId: "gemini",
        modelId: "Agent default",
        runnerId: paired.runnerId,
      });
      expect(sent).toMatchObject({ status: 400, body: { error: "Install it first" } });
      expect(await threads()).toBe(before);
      await sleep(1_000);
      expect(existsSync(downloads)).toBe(false);

      // Claude Code can come from npm, and then only as one exact version.
      const failed = await cloud.chat(ana, {
        prompt: "hello",
        providerId: "claude",
        modelId: "Agent default",
        runnerId: paired.runnerId,
      });
      const thread = await cloud.waitForThread(
        ORG,
        failed.body.session.id,
        (current) => current.status !== "working"
      );
      expect(thread.messages.filter((row) => row.role === "agent")).toEqual([]);
      const used = readFileSync(downloads, "utf8").trim();
      expect(used).toMatch(/^npx -y @agentclientprotocol\/claude-agent-acp@\d+\.\d+\.\d+$/);
    } finally {
      await bare.close();
    }
  }, 60_000);

  it("forgets an unused approval after 15 minutes (part of ACT-06)", async () => {
    const thread = await turn([{ say: "ready" }]);
    await terminal(thread.id, "pty_decide", { decision: "allow-once" });
    expect((await terminal(thread.id, "pty_status")).body.terminal.approval).toBe("allowed");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 15 * 60_000 + 1_000 });
    try {
      const status = await waitFor(
        "the computer to check in",
        async () => {
          const reply = await terminal(thread.id, "pty_status");
          return reply.body.terminal.available ? reply.body.terminal : null;
        },
        60_000
      );
      expect(status.approval).toBe("required");
      const opened = await terminal(thread.id, "pty_create");
      expect(opened.body.error).toBe("Approval is required before the terminal starts.");
    } finally {
      vi.useRealTimers();
    }
  }, 90_000);
});
