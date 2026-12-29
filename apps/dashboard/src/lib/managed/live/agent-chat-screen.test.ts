/**
 * T40 rows HST-01, HST-03, HST-05, RUN-06, ACS-02, 03, 04 and 10, ACO-07 and
 * ACX-06, on Cloud: the real routes, and the real screen where the row is about
 * what a person sees.
 */
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";

import { Effect } from "effect";
import type { Page } from "@playwright/test";
import { stateDatabaseUrl } from "clawql-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  holdAuditAppendLock,
  readAuditLogText,
} from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

/** Every program the console starts, by any of Node's ways to start one. */
const startedPrograms = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const names = ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"];
  const tracked = Object.fromEntries(
    names.map((name) => {
      const original = actual[name as "spawn"] as (...args: unknown[]) => unknown;
      return [
        name,
        (...args: unknown[]) => {
          startedPrograms.push(`${name} ${String(args[0])}`);
          return original(...args);
        },
      ];
    })
  );
  return { ...actual, ...tracked };
});

import {
  startScreenServer,
  type ScreenServer,
} from "../../../../e2e-cloud/helpers/agent-chat-screen";
import {
  agentPrompt,
  connectComputer,
  createTestComputer,
  descendantPids,
  git,
  sleep,
  startTestConsole,
  waitFor,
  type ConsolePerson,
  type TestComputer,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";
import {
  holdManagedAuditChainAppendForTests,
  loadRawManagedAuditChainRecordsEffect,
} from "@/lib/managed/live/audit-chain";
import {
  createAgentChatSession,
  mutateAgentChatJournalEffect,
  replaceAgentChatSession,
  type AgentChatSession,
} from "@/lib/managed/live/agent-session-journal";

const ORG = "org_agent_chat_screen";
const WEBHOOK_SECRET = "t40-screen-webhook-secret";
const BLOCKED = {
  error: "Connect your computer to run code. Ontologiql's servers never run it.",
  code: "hosted_execution_blocked",
};

describe("Agent Chat on Cloud", () => {
  let cloud: TestConsole;
  let screen: ScreenServer;
  let ana: ConsolePerson;
  let max: ConsolePerson;
  let admin: ConsolePerson;
  let ollama: Server;

  beforeAll(async () => {
    ollama = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/tags") res.end(JSON.stringify({ models: [{ name: "qwen2.5:0.5b" }] }));
      else res.end(JSON.stringify({ message: { role: "assistant", content: "local reply" } }));
    });
    await new Promise<void>((resolve) => ollama.listen(0, "127.0.0.1", resolve));
    const address = ollama.address();
    if (!address || typeof address === "string") throw new Error("no port");
    cloud = await startTestConsole({
      orgIds: [ORG],
      env: {
        CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
        CLAWQL_AGENT_CHAT_LOCAL_BASE_URL: `http://127.0.0.1:${address.port}`,
      },
    });
    screen = await startScreenServer(cloud);
    ana = await cloud.person({ orgId: ORG, name: "ana" });
    max = await cloud.person({ orgId: ORG, name: "max" });
    admin = await cloud.person({ orgId: ORG, name: "root", role: "Admin" });
  }, 90_000);

  afterAll(async () => {
    await screen?.close();
    await cloud?.close();
    await new Promise<void>((resolve) => ollama.close(() => resolve()));
  });

  async function savedThread(
    changes: Partial<AgentChatSession> & { readonly title: string }
  ): Promise<string> {
    const base = createAgentChatSession({
      title: changes.title,
      codingAgent: "Claude Code",
      providerId: "claude",
      providerLabel: "Claude Code",
      modelId: "Agent default",
      createdByUserId: ana.userId,
    });
    const session = { ...base, ...changes };
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG,
        mutate: (sessions) => ({
          sessions: replaceAgentChatSession(sessions, session),
          result: null,
        }),
      })
    );
    return session.id;
  }

  async function openThread(page: Page, id: string): Promise<void> {
    await page.getByTestId(`agent-chat-session-${id}`).click();
    await page.getByTestId("agent-chat-thread-title").waitFor();
  }

  /** Nothing starts, whatever it is called, while \`work\` runs. */
  async function withoutStartingPrograms(work: () => Promise<void>): Promise<void> {
    const children = new Set(descendantPids(process.pid));
    const before = startedPrograms.length;
    await work();
    expect(startedPrograms.slice(before)).toEqual([]);
    // The browser and the bundler run here too, and were running before.
    const names = descendantPids(process.pid)
      .filter((pid) => !children.has(pid))
      .map((pid) => {
        try {
          return readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
        } catch {
          return "";
        }
      })
      .filter((name) => name && !/chrom|esbuild/i.test(name));
    expect(names).toEqual([]);
  }
  const clonedFolders = () =>
    ["agent-workspaces", "repo-bases"].filter((name) =>
      existsSync(join(cloud.home, "orgs", ORG, "Dashboard", name))
    );

  it("refuses every action that would run code when no computer is paired (HST-01)", async () => {
    const id = await savedThread({ title: "no computer" });
    // The list in T01, step 4, of docs/release/ontologiql-launch-tasks.md.
    const gets = [
      "workspaceFiles=1",
      "workspaceFile=README.md",
      "browser=1",
      "browserFrame=1",
      "diffScope=branch",
      "diffScope=unstaged",
    ];
    const posts: Record<string, Record<string, unknown>> = {
      pty_status: {},
      pty_decide: { decision: "allow-once" },
      pty_create: {},
      pty_attach: {},
      pty_input: { data: "id\n" },
      pty_resize: { cols: 80, rows: 24 },
      pty_read: {},
      register_acp_agent: { acpAgentName: "mine", acpLaunchCommand: "mine-acp" },
      start_dev_server: { command: "node server.js" },
      hosted_browser: { browserAction: "start" },
      run_workspace_command: { kind: "shell", command: "id" },
      write_workspace_file: { path: "a.txt", content: "a", ifMatchContentHash: "0" },
      ensure_repository_base: { repositoryId: "repo_0123456789ab" },
      evict_repository_base: { repositoryId: "repo_0123456789ab" },
      revert_turn: { checkpointRef: "ckpt_0123456789ab" },
      open_pull_request: { title: "a title" },
    };
    await withoutStartingPrograms(async () => {
      for (const query of gets) {
        const reply = await cloud.call(
          ana,
          "GET",
          `/api/managed/agent-chat?sessionId=${id}&${query}`
        );
        expect({ query, status: reply.status, body: reply.body }).toEqual({
          query,
          status: 409,
          body: BLOCKED,
        });
      }
      for (const [action, body] of Object.entries(posts)) {
        const reply = await cloud.chat(ana, { action, sessionId: id, ...body });
        expect({ action, status: reply.status, body: reply.body }).toEqual({
          action,
          status: 409,
          body: BLOCKED,
        });
      }
    });
    expect(clonedFolders()).toEqual([]);
  }, 60_000);

  it("starts no coding agent from chat, a schedule, a webhook, or a child thread (HST-03)", async () => {
    const added = await cloud.chat(admin, { action: "add_repository", fullName: "acme/widgets" });
    const repositoryId = added.body.repository.id as string;
    const claude = { providerId: "claude", modelId: "Agent default" };
    const threads = async () =>
      (await cloud.call(admin, "GET", "/api/managed/agent-chat")).body.sessions.length as number;

    await withoutStartingPrograms(async () => {
      const before = await threads();
      const chat = await cloud.chat(ana, {
        prompt: "list the files",
        ...claude,
        repository: { fullName: "acme/widgets", ref: "main" },
        repositoryId,
      });
      expect(chat).toMatchObject({ status: 409, body: BLOCKED });

      const automations = (body: Record<string, unknown>) =>
        cloud.call(admin, "POST", "/api/managed/agent-chat/automations", body);
      const scheduled = await automations({
        kind: "schedule",
        repositoryId,
        prompt: "every minute",
        intervalMs: 60_000,
        ...claude,
      });
      expect(scheduled.status, scheduled.text).toBe(200);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 });
      const ticked = await automations({ action: "tick" });
      vi.useRealTimers();
      expect(ticked.body.fired).toHaveLength(1);
      expect(ticked.body.fired[0]).toMatchObject({
        status: "failed",
        sessionId: null,
        reason: BLOCKED.error,
      });
      expect(await threads()).toBe(before);

      const parent = await savedThread({
        title: "opened a pull request",
        repository: {
          owner: "acme",
          name: "widgets",
          fullName: "acme/widgets",
          ref: "main",
          cloneUrl: "https://github.com/acme/widgets.git",
          headSha: null,
          provisionedAt: null,
          repositoryId,
        },
        pullRequest: {
          url: "https://github.com/acme/widgets/pull/42",
          number: 42,
          title: "widgets",
          branch: "a-branch",
          base: "main",
          body: "",
          comments: [],
          reviewers: [],
          checks: null,
        },
      });
      const event = JSON.stringify({
        action: "completed",
        check_run: {
          id: 7,
          name: "ci",
          status: "completed",
          conclusion: "failure",
          head_sha: "d".repeat(40),
          pull_requests: [{ number: 42 }],
        },
        repository: { name: "widgets", full_name: "acme/widgets", owner: { login: "acme" } },
      });
      const webhook = await fetch(`${cloud.url}/api/webhooks/github/agent-chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "check_run",
          "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(event).digest("hex")}`,
        },
        body: event,
      });
      expect(webhook.status).toBe(409);
      expect(await webhook.json()).toMatchObject({ code: BLOCKED.code });

      const child = await cloud.chat(ana, { action: "delegate_session", sessionId: parent });
      expect(child.status, child.text).toBe(200);
      const childId = child.body.session.id as string;
      const asked = await cloud.chat(ana, {
        sessionId: childId,
        prompt: "do your part",
        ...claude,
      });
      expect(asked).toMatchObject({ status: 409, body: BLOCKED });
      for (const id of [parent, childId]) {
        expect((await cloud.thread(ORG, id)).status).not.toBe("working");
      }
    });
    expect(clonedFolders()).toEqual([]);
  }, 60_000);

  it("shows no way to run code on a thread without a computer, and offers to connect one (HST-05)", async () => {
    const id = await savedThread({ title: "still no computer" });
    const controls = [
      ...["files", "terminal", "preview"].map((pane) => `agent-chat-pane-${pane}`),
      ...["files", "terminal", "preview"].map((pane) => `agent-chat-phone-${pane}`),
      ...["agent-chat-files", "agent-chat-terminal", "agent-chat-preview"],
      ...["agent-chat-run-setup", "agent-chat-run-checks", "agent-chat-start-dev-server"],
    ];
    for (const width of [1500, 390]) {
      const page = await screen.open(ana, { width });
      const offered = async () => {
        const text = await page.locator("body").innerText();
        expect(text).toContain("Connect your computer to use coding agents.");
        for (const control of controls) {
          expect(await page.getByTestId(control).count(), `${control} at ${width}`).toBe(0);
        }
        expect(text).not.toMatch(/\b(Run setup|Run checks|Start stored server)\b/);
      };
      await openThread(page, id);
      await page.getByText("Connect your computer to use coding agents.").first().waitFor();
      await offered();
      if (width === 390) await page.getByTestId("agent-chat-phone-back").click();
      await page.getByTestId("agent-chat-new").click();
      await page.getByTestId("agent-chat-computer-status").waitFor();
      await offered();
      await page.context().close();
    }
  }, 60_000);

  describe("with a paired computer", () => {
    let laptop: TestComputer;
    let runnerId: string;
    let shop: { readonly id: string; readonly folder: string };
    let blog: { readonly id: string; readonly folder: string };

    beforeAll(async () => {
      laptop = await createTestComputer(cloud.url);
      laptop.installAgent("claude-agent-acp");
      shop = await laptop.addProject("shop");
      blog = await laptop.addProject("blog");
      ({ runnerId } = await connectComputer(cloud, ana, laptop, "ana-laptop"));
    }, 60_000);

    afterAll(async () => {
      await laptop?.close();
    });

    it("runs a whole turn on the screen: live text, one yes, one no, and the changes git has (RUN-06)", async () => {
      const page = await screen.open(ana);
      await page.getByTestId("agent-chat-new").click();
      await page.getByTestId("agent-chat-provider").click();
      await page.getByTestId("agent-chat-provider-option-claude").click();
      await page.getByTestId("agent-chat-computer").selectOption(runnerId);
      await page.getByTestId("agent-chat-project").selectOption(shop.id);
      await page
        .getByTestId("agent-chat-composer")
        .fill(
          agentPrompt("tidy the shop", [
            { say: "First I look around. " },
            { wait: 2_500 },
            { say: "Then I write. " },
            { write: "README.md", content: "shop\nopen daily\n" },
            { write: "notes/list.md", content: "- milk\n- bread\n" },
            { wait: 1_500 },
            { ask: "Update prices", path: "prices.txt", content: "low\n" },
            { ask: "Update opening hours", path: "hours.txt", content: "never\n" },
            { say: "All done." },
          ])
        );
      await page.getByTestId("agent-chat-send").click();

      const transcript = page.getByTestId("agent-chat-transcript");
      /** What the agent said, without the person's own message. */
      const said = async () =>
        (await transcript.innerText())
          .split("\n")
          .filter((line) => !line.startsWith("STEPS:"))
          .join("\n");
      const shows = (text: string) =>
        waitFor(`"${text}" on the screen`, async () => (await said()).includes(text));
      // The first words are there while the agent is still working on the next ones.
      await shows("First I look around.");
      expect(await said()).not.toContain("Then I write.");
      await shows("Then I write.");
      expect(laptop.agentLog().some((row) => row.type === "finished")).toBe(false);

      const permission = page.getByTestId("agent-chat-permission");
      const asked = (text: string) =>
        waitFor(`the question "${text}"`, async () =>
          (await permission.count()) ? (await permission.innerText()).includes(text) : false
        );
      await asked("Update prices");
      await page.getByTestId("agent-chat-allow-once").click();
      await asked("Update opening hours");
      await page.getByTestId("agent-chat-reject").click();
      await shows("All done.");

      const worktree = laptop.agentLog().findLast((row) => row.type === "started")!.cwd!;
      expect(readFileSync(join(worktree, "prices.txt"), "utf8")).toBe("low\n");
      expect(existsSync(join(worktree, "hours.txt"))).toBe(false);
      const answers = laptop.agentLog().filter((row) => row.type === "answer");
      expect(answers.map((row) => row.option)).toEqual(["allow-once", "reject-once"]);

      const pane = page.getByTestId("agent-chat-changes");
      await waitFor("the changes on the screen", async () => {
        const text = await pane.innerText();
        return ["README.md", "list.md", "prices.txt"].every((name) => text.includes(name));
      });
      expect(await pane.innerText()).not.toContain("hours.txt");

      // What git says changed, against what the thread and the screen say.
      const inWorktree = (...args: string[]) => git(worktree, laptop.userHome, ...args);
      inWorktree("add", "-A", "--intent-to-add");
      const fromGit = inWorktree("diff", "--name-only", "HEAD").trim().split("\n").sort();
      expect(fromGit).toEqual(["README.md", "notes/list.md", "prices.txt"]);
      const changedLines = (diff: string) =>
        diff.split("\n").filter((line) => /^[+-](?![+-]{2} )/.test(line));
      const listed = await cloud.call(ana, "GET", "/api/managed/agent-chat");
      const thread = (listed.body.sessions as AgentChatSession[]).find((row) =>
        row.title.startsWith("tidy the shop")
      )!;
      const changes = (await cloud.thread(ORG, thread.id)).changes!;
      expect(changes.map((row) => row.path).sort()).toEqual(fromGit);
      for (const change of changes) {
        expect(changedLines(change.diff), change.path).toEqual(
          changedLines(inWorktree("diff", "HEAD", "--", change.path))
        );
      }
      await page.context().close();
    }, 90_000);

    it("groups the board by project and status, with counts that match the list (ACO-07)", async () => {
      const on = (project: { id: string }) => ({ runnerId, projectId: project.id });
      const statuses = ["idle", "idle", "done", "blocked"] as const;
      for (const [index, status] of statuses.entries()) {
        await savedThread({ title: `shop ${status} ${index}`, status, ...on(shop) });
        await savedThread({ title: `blog ${status} ${index}`, status, ...on(blog) });
      }
      const page = await screen.open(ana);
      // The names of the projects come from the paired computer.
      await waitFor("the computer", () =>
        cloud.requests.some((row) => row.path === "/api/managed/runners" && row.status === 200)
      );
      const listed = (
        (await cloud.call(ana, "GET", "/api/managed/agent-chat")).body
          .sessions as AgentChatSession[]
      ).map((row) => ({
        status: row.status,
        project: row.repository?.fullName
          ? row.repository.fullName
          : row.projectId === shop.id
            ? "shop"
            : row.projectId === blog.id
              ? "blog"
              : "No project",
      }));
      const inList = page.locator('[data-testid^="agent-chat-session-acs_"]');
      await inList.first().waitFor();
      expect(await inList.count()).toBe(listed.length);
      await page.getByTestId("agent-chat-board-toggle").click();
      await page.getByRole("heading", { name: /^blog \(4\)$/ }).waitFor();

      expect(await page.getByTestId("agent-chat-board-total").innerText()).toBe(
        `${listed.length} threads`
      );
      const labels: Record<string, string> = {
        waiting_approval: "Waiting on a person",
        working: "Working",
        blocked: "Blocked",
        idle: "Idle",
        done: "Done",
      };
      const shown = await page.getByTestId("agent-chat-board-project").evaluateAll((sections) =>
        sections.map((section) => ({
          project: section.querySelector("h3")!.textContent!.trim(),
          statuses: [...section.querySelectorAll('[data-testid="agent-chat-board-status"]')].map(
            (group) => ({
              label: group.querySelector("h4")!.textContent!.trim(),
              threads: group.querySelectorAll("li").length,
            })
          ),
        }))
      );
      const expected = [...new Set(listed.map((row) => row.project))].map((project) => {
        const rows = listed.filter((row) => row.project === project);
        return {
          project: `${project} (${rows.length})`,
          statuses: Object.keys(labels)
            .map((status) => ({
              status,
              threads: rows.filter((row) => row.status === status).length,
            }))
            .filter((row) => row.threads > 0)
            .map((row) => ({
              label: `${labels[row.status]} (${row.threads})`,
              threads: row.threads,
            })),
        };
      });
      const byName = (a: { project: string }, b: { project: string }) =>
        a.project.localeCompare(b.project);
      expect(shown.sort(byName)).toEqual(expected.sort(byName));

      // Enough of it is on the screen at once to read as a board.
      const area = (await page.getByTestId("agent-chat-thread-scroll").boundingBox())!;
      let visible = 0;
      for (const row of await page.locator('[data-testid^="agent-chat-board-thread-"]').all()) {
        const box = (await row.boundingBox())!;
        if (box.y >= area.y && box.y + box.height <= area.y + area.height) visible += 1;
      }
      expect(visible).toBeGreaterThanOrEqual(6);
      await page.context().close();
    }, 60_000);

    it("keeps a running local model out of Claude Code (ACX-06)", async () => {
      const LOCAL = "qwen2.5:0.5b";
      const providers = (await cloud.call(ana, "GET", "/api/managed/agent-chat")).body
        .providers as { id: string; available: boolean; models: string[] }[];
      expect(providers.find((row) => row.id === "local")).toMatchObject({
        available: true,
        models: [LOCAL],
      });
      const on = { runnerId, projectId: shop.id };
      const plain = await savedThread({ title: "claude thread", ...on });
      const confused = await savedThread({
        title: "claude with a local id",
        modelId: LOCAL,
        ...on,
      });
      const page = await screen.open(ana);
      const target = () => page.getByTestId("agent-chat-target").innerText();
      // Pick the local model first, as a person who was just using it would have.
      await page.getByTestId("agent-chat-new").click();
      await page.getByTestId("agent-chat-provider").click();
      await page.getByTestId("agent-chat-provider-option-local").click();
      expect(await target()).toContain(LOCAL);

      for (const id of [plain, confused]) {
        await openThread(page, id);
        await waitFor("Claude Code in the message box", async () =>
          (await page.getByTestId("agent-chat-talking-to").innerText()).includes("Claude Code")
        );
        expect(await target()).not.toContain(LOCAL);
        await page.getByTestId("agent-chat-model").click();
        const options = page.locator('[data-testid^="agent-chat-model-option-"]');
        await options.first().waitFor();
        expect((await options.allInnerTexts()).join("\n")).not.toContain(LOCAL);
        await page.keyboard.press("Escape");
        await options.first().waitFor({ state: "detached" });
      }
      await page.context().close();

      const prompts = laptop.agentLog().length;
      for (const target of [{ sessionId: plain }, on]) {
        const sent = await cloud.chat(ana, {
          prompt: "hello",
          providerId: "claude",
          modelId: LOCAL,
          ...target,
        });
        expect(sent).toMatchObject({
          status: 400,
          body: { error: `${LOCAL} is a local model. Claude Code cannot run it.` },
        });
      }
      expect(laptop.agentLog()).toHaveLength(prompts);
    }, 60_000);
  });

  const lifecycle = (id: string) => [
    { action: "rename_session", sessionId: id, title: "renamed by someone else" },
    { action: "fork_session", sessionId: id },
    { action: "archive_session", sessionId: id },
    { action: "delete_session", sessionId: id },
  ];

  it("lets an org admin rename, fork, archive, and delete another person's thread (ACS-02)", async () => {
    const id = await savedThread({ title: "ana's thread" });
    for (const body of lifecycle(id)) {
      const refused = await cloud.chat(max, body);
      expect({ action: body.action, status: refused.status }).toEqual({
        action: body.action,
        status: 403,
      });
    }
    const [rename, fork, archive, remove] = lifecycle(id);
    const renamed = await cloud.chat(admin, rename!);
    expect(renamed.status, renamed.text).toBe(200);
    expect((await cloud.thread(ORG, id)).title).toBe("renamed by someone else");
    const forked = await cloud.chat(admin, fork!);
    expect(forked.status, forked.text).toBe(200);
    expect(forked.body.session.id).not.toBe(id);
    expect(forked.body.session.createdByUserId).toBe(admin.userId);
    expect((await cloud.chat(admin, archive!)).status).toBe(200);
    expect((await cloud.thread(ORG, id)).archivedAt).toBeTruthy();
    expect((await cloud.chat(admin, remove!)).status).toBe(200);
    expect((await cloud.deletedThread(ORG, id)).createdByUserId).toBe(ana.userId);
  }, 30_000);

  it("needs an admin for an old thread that names no owner (ACS-03)", async () => {
    const id = await savedThread({ title: "from before owners", createdByUserId: null });
    for (const person of [ana, max]) {
      for (const body of lifecycle(id)) {
        const refused = await cloud.chat(person, body);
        expect({ action: body.action, status: refused.status }).toEqual({
          action: body.action,
          status: 403,
        });
      }
    }
    expect(await cloud.thread(ORG, id)).toMatchObject({
      title: "from before owners",
      archivedAt: null,
      deletedAt: null,
    });
    for (const body of lifecycle(id)) {
      const allowed = await cloud.chat(admin, body);
      expect({ action: body.action, status: allowed.status }).toEqual({
        action: body.action,
        status: 200,
      });
    }
  }, 30_000);

  it("seals a deletion before it changes the thread, and keeps what was said (ACS-04)", async () => {
    const said = { id: "msg_1", role: "operator" as const, text: "keep this", at: "2026-12-27" };
    const id = await savedThread({ title: "to be deleted", messages: [said] });
    const chain = join(cloud.home, "orgs", ORG, "Dashboard", "audit-chain.jsonl");
    const auditLog = { path: chain, orgId: ORG };
    const entries = async () => {
      if (stateDatabaseUrl()) {
        const records = await Effect.runPromise(
          loadRawManagedAuditChainRecordsEffect({ orgId: ORG })
        );
        return records.length;
      }
      return existsSync(chain) ? readFileSync(chain, "utf8").trim().split("\n").length : 0;
    };
    const before = await entries();
    // While the audit entry is still being written, the thread is as it was.
    const finishWriting = stateDatabaseUrl()
      ? await holdAuditAppendLock(auditLog)
      : holdManagedAuditChainAppendForTests();
    const deleting = cloud.chat(ana, { action: "delete_session", sessionId: id });
    await sleep(1_000);
    expect(await entries()).toBe(before);
    expect((await cloud.thread(ORG, id)).deletedAt).toBeNull();
    await finishWriting();
    const deleted = await deleting;
    expect(deleted.status, deleted.text).toBe(200);
    expect(await entries()).toBeGreaterThan(before);

    const journal = await cloud.deletedThread(ORG, id);
    expect(journal.messages.map((row) => row.text)).toEqual(["keep this"]);
    const row = journal.activity!.find((item) => item.title === "Deleted thread")!;
    const sealed = (await readAuditLogText(auditLog))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; time?: string });
    expect(row.wormEntryId).toMatch(/^aud_/);
    expect(sealed.some((entry) => entry.id === row.wormEntryId)).toBe(true);
    const list = await cloud.call(ana, "GET", "/api/managed/agent-chat?includeArchived=1");
    expect(list.text).not.toContain(id);
  }, 30_000);

  it("has no place to type a runner address, and the API does not take one (ACS-10)", async () => {
    for (const page of ["chat", "setup"] as const) {
      const shown = await screen.open(admin, { page });
      const fields = await shown.locator("input, textarea").evaluateAll((all) =>
        all.map((field) => {
          const input = field as HTMLInputElement;
          const label = input.labels?.[0]?.textContent ?? "";
          return `${label} ${input.placeholder} ${input.getAttribute("aria-label") ?? ""} ${input.dataset.testid ?? ""}`;
        })
      );
      expect(fields.length).toBeGreaterThan(2);
      expect(fields.filter((field) => /runner|computer.*(url|address)/i.test(field))).toEqual([]);
      expect(await shown.locator("body").innerText()).not.toMatch(
        /runner (url|address|host)|add runner/i
      );
      await shown.context().close();
    }
    let reached = 0;
    const typedIn = createServer((_req, res) => {
      reached += 1;
      res.end("{}");
    });
    await new Promise<void>((resolve) => typedIn.listen(0, "127.0.0.1", resolve));
    const address = typedIn.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const runnerUrl = `http://127.0.0.1:${address.port}`;
    for (const action of ["add_runner_host", "set_runner_host", "add_runner"]) {
      const saved = await cloud.chat(admin, { action, runnerLabel: "lab", runnerUrl });
      expect(saved).toMatchObject({ status: 400, body: { error: "unsupported_action" } });
    }
    const used = await cloud.chat(admin, {
      prompt: "hello",
      providerId: "claude",
      modelId: "Agent default",
      runnerUrl,
      runnerBaseUrl: runnerUrl,
    });
    expect(used).toMatchObject({ status: 409, body: BLOCKED });
    expect(reached).toBe(0);
    await new Promise<void>((resolve) => typedIn.close(() => resolve()));
  }, 60_000);
});
