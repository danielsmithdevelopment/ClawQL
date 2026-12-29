/**
 * T40 rows RUN-02, 03, 05, 09, 10, 12, 13, 14, 15 and 16.
 *
 * The `ontologiql runner` program runs as its own process with its own home
 * folder, and talks to the real console routes over HTTP.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { allStateRows } from "../../../../../../scripts/testing/postgres-state/state-store.mjs";

import {
  agentPrompt,
  connectComputer,
  createTestComputer,
  descendantPids,
  git,
  openSockets,
  pidAlive,
  readTree,
  startTestConsole,
  waitFor,
  type AgentStep,
  type ConsolePerson,
  type TestComputer,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";

const ORG_A = "org_run_a";
const ORG_B = "org_run_b";
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("the runner program against the real console routes", () => {
  let cloud: TestConsole;
  let ana: ConsolePerson;
  let max: ConsolePerson;
  let bo: ConsolePerson;
  const computers: TestComputer[] = [];

  beforeAll(async () => {
    cloud = await startTestConsole({ orgIds: [ORG_A, ORG_B] });
    ana = await cloud.person({ orgId: ORG_A, name: "ana" });
    max = await cloud.person({ orgId: ORG_A, name: "max" });
    bo = await cloud.person({ orgId: ORG_B, name: "bo" });
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Promise.all(computers.splice(0).map((computer) => computer.close()));
  });

  afterAll(async () => {
    await cloud.close();
  });

  async function computer(): Promise<TestComputer> {
    const made = await createTestComputer(cloud.url);
    computers.push(made);
    made.installAgent("claude-agent-acp");
    return made;
  }

  async function startTurn(
    person: ConsolePerson,
    runnerId: string,
    projectId: string | null,
    text: string,
    steps: readonly AgentStep[]
  ): Promise<string> {
    const sent = await cloud.chat(person, {
      prompt: agentPrompt(text, steps),
      providerId: "claude",
      modelId: "Agent default",
      runnerId,
      projectId,
    });
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.session.status).toBe("working");
    return sent.body.session.id as string;
  }

  it("gives one computer per pairing code and the same 401 for every failure (RUN-02)", async () => {
    const issue = async (person: ConsolePerson): Promise<string> => {
      const issued = await cloud.call(person, "POST", "/api/managed/runners", {
        action: "issue_code",
      });
      expect(issued.status).toBe(200);
      return issued.body.code as string;
    };
    const pair = (code: string, label: string) =>
      cloud.call(null, "POST", "/api/runner/v1/pair", {
        code,
        label,
        platform: "linux",
        runnerVersion: "8.0.0",
      });
    const labels = async (person: ConsolePerson): Promise<string[]> => {
      const listed = await cloud.call(person, "GET", "/api/managed/runners");
      return (listed.body.runners as { label: string }[]).map((row) => row.label);
    };

    const once = await issue(ana);
    expect((await pair(once, "run02-first")).status).toBe(200);
    const reused = await pair(once, "run02-reused");

    const together = await issue(ana);
    const both = await Promise.all([
      pair(together, "run02-together"),
      pair(together, "run02-together"),
    ]);
    const winners = both.filter((reply) => reply.status === 200);
    const losers = both.filter((reply) => reply.status !== 200);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);

    // The secret stays the same and only the org part names someone else's org.
    const moved = await issue(ana);
    const otherOrg = `clpair_${Buffer.from(ORG_B).toString("base64url")}.${moved.split(".")[1]}`;
    const wrongOrg = await pair(otherOrg, "run02-wrong-org");
    const noSuchOrg = await pair(
      `clpair_${Buffer.from("org_missing").toString("base64url")}.${moved.split(".")[1]}`,
      "run02-missing-org"
    );

    const late = await issue(ana);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 + 1_000 });
    const expired = await pair(late, "run02-expired");
    vi.useRealTimers();

    const failures = { reused, concurrent: losers[0]!, wrongOrg, noSuchOrg, expired };
    for (const [name, reply] of Object.entries(failures)) {
      expect({ name, status: reply.status, text: reply.text }).toEqual({
        name,
        status: 401,
        text: JSON.stringify({ error: "Pairing failed" }),
      });
    }
    expect((await labels(ana)).filter((label) => label.startsWith("run02-")).sort()).toEqual([
      "run02-first",
      "run02-together",
    ]);
    expect((await labels(bo)).filter((label) => label.startsWith("run02-"))).toEqual([]);
  });

  it("keeps the pairing code and token out of saved files, logs, and output (RUN-03)", async () => {
    const serverLog: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
        serverLog.push(args.map(String).join(" "));
      });
    }
    const laptop = await computer();
    const { runnerId, code } = await connectComputer(cloud, ana, laptop, "run03");
    const credentialsPath = join(laptop.runnerHome, "runner", "credentials.json");
    const { token } = JSON.parse(readFileSync(credentialsPath, "utf8")) as { token: string };
    const threadId = await startTurn(ana, runnerId, null, "say hello", [{ say: "hello" }]);
    await cloud.waitForThread(ORG_A, threadId, (thread) => thread.status === "idle");
    // Commands a person would run next, including one that fails.
    expect((await laptop.cli("status")).output).toContain("Paired as run03.");
    expect((await laptop.pair(code, "run03-again")).output).toContain("Pairing failed");
    const listed = await cloud.call(ana, "GET", "/api/managed/runners");

    const secrets = {
      code,
      "code secret": code.split(".")[1]!,
      token,
      "token secret": token.split(".").at(-1)!,
    };
    const places = {
      "console files": [...readTree(cloud.home), ...(await allStateRows())],
      "computer files": readTree(laptop.userHome).filter((file) => file.path !== credentialsPath),
      "agent records": readTree(laptop.binDir),
      "runner output": [{ path: "stdout and stderr", text: laptop.output() }],
      "console log": [{ path: "console", text: serverLog.join("\n") }],
      "computer list": [{ path: "response", text: listed.text }],
      thread: [{ path: "journal", text: JSON.stringify(await cloud.thread(ORG_A, threadId)) }],
    };
    expect(places["console files"].length).toBeGreaterThan(3);
    expect(laptop.output()).toContain("Paired this computer as run03.");
    const found = Object.entries(places).flatMap(([place, files]) =>
      files.flatMap((file) =>
        Object.entries(secrets)
          .filter(([, secret]) => file.text.includes(secret))
          .map(([name]) => `${name} in ${place}: ${file.path}`)
      )
    );
    expect(found).toEqual([]);

    const store = places["console files"].find((file) => file.path.endsWith("runners.json"))!;
    expect(store.text).toContain(sha256(code));
    expect(store.text).toContain(sha256(token));
    expect(statSync(credentialsPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(laptop.runnerHome, "runner")).mode & 0o777).toBe(0o700);
  }, 60_000);

  it("opens no port and connects out only to the console, over https for any other host (RUN-05)", async () => {
    const laptop = await computer();
    const { runnerId } = await connectComputer(cloud, ana, laptop, "run05");
    const threadId = await startTurn(ana, runnerId, null, "wait", [
      { say: "busy" },
      { hang: true },
    ]);
    await waitFor("the agent to start", () =>
      laptop.agentLog().find((row) => row.type === "prompt")
    );

    const runnerPids = [laptop.pid!, ...descendantPids(laptop.pid!)];
    expect(runnerPids.length).toBeGreaterThan(1);
    const seen = [];
    for (let sample = 0; sample < 20; sample += 1) {
      seen.push(...openSockets(runnerPids));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const consoleAddress = laptop.cloudUrl.replace("http://", "");
    expect(seen.filter((socket) => socket.listening)).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect([...new Set(seen.map((socket) => socket.remote))]).toEqual([consoleAddress]);

    // The same scan does see a program that listens.
    const listener = spawn(process.execPath, [
      "-e",
      "require('net').createServer().listen(0, '0.0.0.0', () => console.log('up'))",
    ]);
    await new Promise((resolve) => listener.stdout.once("data", resolve));
    expect(openSockets([listener.pid!]).filter((socket) => socket.listening)).toHaveLength(1);
    listener.kill("SIGKILL");

    // Plain http is for a loopback test console only.
    const plain = await laptop.cli("pair", "--code", "clpair_x.y", "--url", "http://192.0.2.10");
    expect(plain).toEqual({
      status: 1,
      output: "The runner accepts only https cloud addresses.\n",
    });
    const credentialsPath = join(laptop.runnerHome, "runner", "credentials.json");
    const saved = JSON.parse(readFileSync(credentialsPath, "utf8")) as Record<string, string>;
    await cloud.chat(ana, { action: "stop_turn", sessionId: threadId });
    await laptop.kill("SIGTERM");
    writeFileSync(credentialsPath, JSON.stringify({ ...saved, url: "http://192.0.2.10" }));
    const started = await laptop.cli("up", "--no-sandbox");
    expect(started.status).toBe(1);
    expect(started.output).toContain("The runner accepts only https cloud addresses.");
  }, 60_000);

  it("says the turn ended when the runner program stops, and does not continue it (RUN-09)", async () => {
    const laptop = await computer();
    const { runnerId } = await connectComputer(cloud, ana, laptop, "run09");
    const threadId = await startTurn(ana, runnerId, null, "long job", [
      { say: "halfway" },
      { hang: true },
    ]);
    const agent = await waitFor("the agent to start", () =>
      laptop.agentLog().find((row) => row.type === "prompt")
    );
    await laptop.kill("SIGKILL");
    await laptop.up();

    const ended = await cloud.waitForThread(
      ORG_A,
      threadId,
      (thread) => thread.status !== "working"
    );
    expect(ended.status).toBe("blocked");
    expect(ended.reason).toBe("The runner restarted. This session did not continue.");
    const shown = await cloud.call(ana, "GET", `/api/managed/agent-chat?sessionId=${threadId}`);
    const lines = (shown.body.session.messages as { role: string; text: string }[])
      .filter((row) => row.role !== "operator")
      .map((row) => row.text);
    expect(lines).toContain("The runner restarted. This session did not continue.");
    expect(lines.join("\n")).not.toMatch(/resumed|continued|picked up/i);

    // Nothing sends the old prompt again, and the thread stays ended.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(laptop.agentLog().filter((row) => row.type === "prompt")).toHaveLength(1);
    expect(pidAlive(agent.pid)).toBe(false);
    expect((await cloud.thread(ORG_A, threadId)).status).toBe("blocked");
  }, 60_000);

  it("locks out a disconnected computer and stops its turn within 30 seconds (RUN-10)", async () => {
    const laptop = await computer();
    const { runnerId } = await connectComputer(cloud, ana, laptop, "run10");
    const threadId = await startTurn(ana, runnerId, null, "long job", [
      { say: "working on it" },
      { hang: true },
    ]);
    const agent = await waitFor("the agent to start", () =>
      laptop.agentLog().find((row) => row.type === "prompt")
    );
    const { token } = JSON.parse(
      readFileSync(join(laptop.runnerHome, "runner", "credentials.json"), "utf8")
    ) as { token: string };
    const asRunner = { ...ana, token };
    expect((await cloud.call(asRunner, "GET", "/api/runner/v1/commands")).status).toBe(200);

    const disconnectedAt = Date.now();
    const revoked = await cloud.call(ana, "POST", "/api/managed/runners", {
      action: "revoke",
      runnerId,
    });
    expect(revoked.status).toBe(200);
    expect((await cloud.call(asRunner, "GET", "/api/runner/v1/commands")).status).toBe(401);
    expect(
      (await cloud.call(asRunner, "POST", "/api/runner/v1/events", { envelopes: [] })).status
    ).toBe(401);
    const thread = await cloud.thread(ORG_A, threadId);
    expect(thread.status).toBe("blocked");
    expect(thread.reason).toBe("This computer was disconnected.");

    await waitFor(
      "the agent and the runner to stop",
      () => !pidAlive(agent.pid) && !pidAlive(laptop.pid!),
      30_000
    );
    expect(Date.now() - disconnectedAt).toBeLessThan(30_000);
    expect(laptop.output()).toContain("This computer was disconnected.");
  }, 60_000);

  it("keeps two people and two orgs apart while their agents run at the same time (RUN-12)", async () => {
    const people = [
      { person: ana, word: "anaword41" },
      { person: max, word: "maxword52" },
      { person: bo, word: "boword63" },
    ];
    const running = await Promise.all(
      people.map(async ({ person, word }) => {
        const laptop = await computer();
        const project = await laptop.addProject(`${person.name}-shop`);
        const { runnerId } = await connectComputer(cloud, person, laptop, `run12-${person.name}`);
        return { person, word, laptop, project, runnerId };
      })
    );
    const started = await Promise.all(
      running.map(async (row) => ({
        ...row,
        threadId: await startTurn(row.person, row.runnerId, row.project.id, `keep ${row.word}`, [
          { say: `${row.word} started. ` },
          { wait: 2_500 },
          { write: `${row.word}.txt`, content: row.word },
          { say: `${row.word} finished.` },
        ]),
      }))
    );
    await waitFor("all three agents to be running at once", () =>
      started.every((row) => row.laptop.agentLog().some((log) => log.type === "prompt"))
    );
    expect(
      started.flatMap((row) => row.laptop.agentLog().filter((log) => log.type === "finished"))
    ).toEqual([]);

    for (const row of started) {
      const others = started.filter((other) => other !== row).map((other) => other.word);
      const thread = await cloud.waitForThread(
        row.person.orgId,
        row.threadId,
        (current) => current.status === "idle"
      );
      expect(thread.runnerId).toBe(row.runnerId);
      expect(thread.messages.find((message) => message.role === "agent")?.text).toBe(
        `${row.word} started. ${row.word} finished.`
      );
      expect(thread.changes?.map((change) => change.path)).toEqual([`${row.word}.txt`]);
      const seen = [
        JSON.stringify(thread),
        JSON.stringify(row.laptop.agentLog()),
        ...readTree(row.laptop.root).map((file) => `${file.path}\n${file.text}`),
      ].join("\n");
      expect(seen).toContain(row.word);
      for (const word of others) expect(seen).not.toContain(word);

      const listed = await cloud.call(row.person, "GET", "/api/managed/agent-chat");
      expect(listed.text).toContain(row.word);
      for (const word of others) expect(listed.text).not.toContain(word);
      expect(row.laptop.agentLog().filter((log) => log.type === "prompt")).toHaveLength(1);
    }
  }, 90_000);

  it("leaves uncommitted, staged, and untracked work exactly as it was (RUN-13)", async () => {
    const laptop = await computer();
    const project = await laptop.addProject("shop");
    const at = (...args: string[]) => git(project.folder, laptop.userHome, ...args);
    writeFileSync(join(project.folder, "staged.txt"), "staged one\n");
    at("add", "staged.txt");
    writeFileSync(join(project.folder, "staged.txt"), "staged one\nthen edited\n");
    writeFileSync(join(project.folder, "README.md"), "my unfinished edit\n");
    writeFileSync(join(project.folder, "untracked.txt"), "not in git\n");
    const snapshot = () => ({
      status: at("status", "--porcelain=v1", "--branch"),
      head: at("rev-parse", "HEAD"),
      branch: at("symbolic-ref", "HEAD"),
      staged: at("diff", "--cached"),
      unstaged: at("diff"),
      index: at("ls-files", "--stage"),
      files: readTree(project.folder)
        .filter((file) => !file.path.includes("/.git/"))
        .map((file) => `${file.path} ${sha256(file.text)}`),
    });
    const before = snapshot();
    expect(before.status).toContain("AM staged.txt");
    expect(before.status).toContain(" M README.md");
    expect(before.status).toContain("?? untracked.txt");

    const { runnerId } = await connectComputer(cloud, ana, laptop, "run13");
    const threadId = await startTurn(ana, runnerId, project.id, "change things", [
      { write: "README.md", content: "the agent was here\n" },
      { write: "staged.txt", content: "the agent's file\n" },
      { run: "git add -A && git -c user.name=a -c user.email=a@b.test commit -q -m agent" },
      { write: "after.txt", content: "left uncommitted\n" },
      { say: "done" },
    ]);
    await cloud.waitForThread(ORG_A, threadId, (thread) => thread.status === "idle");
    const session = laptop.agentLog().find((row) => row.type === "started")!;
    const committed = laptop.agentLog().find((row) => row.type === "ran")!;
    expect(committed.stderr).toBe("");
    expect(committed.status).toBe(0);
    expect(snapshot()).toEqual(before);

    const worktree = session.cwd!;
    expect(worktree.startsWith(join(laptop.runnerHome, "worktrees"))).toBe(true);
    const branch = git(worktree, laptop.userHome, "symbolic-ref", "--short", "HEAD").trim();
    expect(branch).toMatch(/^ontologiql\//);
    expect(at("branch", "--show-current").trim()).toBe("main");
    expect(git(worktree, laptop.userHome, "log", "-1", "--format=%s").trim()).toBe("agent");
    expect(readFileSync(join(worktree, "README.md"), "utf8")).toBe("the agent was here\n");
  }, 60_000);

  it("refuses the home folder, the disk root, secret folders, and a folder without git (RUN-14)", async () => {
    const laptop = await computer();
    const plain = join(laptop.userHome, "plain-folder");
    for (const folder of [plain, join(laptop.userHome, ".ssh", "keys")]) {
      mkdirSync(folder, { recursive: true });
    }
    const secretMessage =
      "That folder cannot be a project. Choose a project folder, not your home folder or a secrets folder.\n";
    for (const folder of [
      laptop.userHome,
      "/",
      join(laptop.userHome, ".ssh"),
      join(laptop.userHome, ".ssh", "keys"),
    ]) {
      expect(await laptop.cli("projects", "add", folder), folder).toEqual({
        status: 1,
        output: secretMessage,
      });
    }
    expect(await laptop.cli("projects", "add", plain)).toEqual({
      status: 1,
      output: "That project is not a git repository. The runner works only in a git worktree.\n",
    });
    expect((await laptop.cli("projects", "list")).output).toBe("No projects.\n");
    expect((await laptop.addProject("allowed")).id).toMatch(/^proj_/);
  }, 60_000);

  it("stops an agent, and refuses an approval after its arguments changed (RUN-15)", async () => {
    const laptop = await computer();
    const project = await laptop.addProject("shop");
    const { runnerId } = await connectComputer(cloud, ana, laptop, "run15");
    const stopped = await startTurn(ana, runnerId, project.id, "never ends", [
      { say: "still going" },
      { hang: true },
    ]);
    const agent = await waitFor("the agent to start", () =>
      laptop.agentLog().find((row) => row.type === "prompt")
    );
    expect(pidAlive(agent.pid)).toBe(true);
    const stop = await cloud.chat(ana, { action: "stop_turn", sessionId: stopped });
    expect(stop.status).toBe(200);
    await waitFor("the agent process to end", () => !pidAlive(agent.pid), 15_000);
    const idle = await cloud.waitForThread(ORG_A, stopped, (thread) => thread.status === "idle");
    expect(idle.reason).toBe("cancelled");
    expect(laptop.agentLog().some((row) => row.type === "cancelled")).toBe(true);
    expect(laptop.agentLog().some((row) => row.type === "finished")).toBe(false);

    // The first request is turned down, and the agent asks again with other arguments.
    const asking = await startTurn(ana, runnerId, project.id, "ask twice", [
      { ask: "Update the plan", path: "plan.txt", content: "small change" },
      { ask: "Update the plan", path: "plan.txt", content: "a very different change" },
    ]);
    const waiting = (count: number) =>
      cloud.waitForThread(
        ORG_A,
        asking,
        (thread) =>
          thread.status === "waiting_approval" &&
          laptop.agentLog().filter((row) => row.type === "answer").length === count &&
          !thread.pendingPermission?.delivery
      );
    const first = (await waiting(0)).pendingPermission!;
    const rejected = await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: first.id,
      decision: "reject-once",
      argumentDigest: first.argumentDigest,
    });
    expect(rejected.status, rejected.text).toBe(200);
    const second = (await waiting(1)).pendingPermission!;
    expect(second.prompt).toBe(first.prompt);
    expect(second.argumentDigest).not.toBe(first.argumentDigest);
    const old = await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: second.id,
      decision: "allow-once",
      argumentDigest: first.argumentDigest,
    });
    expect(old.status).toBe(400);
    const stale = await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: first.id,
      decision: "allow-once",
      argumentDigest: first.argumentDigest,
    });
    expect(stale.status).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const worktree = laptop.agentLog().findLast((row) => row.type === "started")!.cwd!;
    expect(existsSync(join(worktree, "plan.txt"))).toBe(false);
    expect((await cloud.thread(ORG_A, asking)).status).toBe("waiting_approval");

    // The person can still approve what is really being asked.
    const approved = await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: second.id,
      decision: "allow-once",
      argumentDigest: second.argumentDigest,
    });
    expect(approved.status, approved.text).toBe(200);
    await cloud.waitForThread(ORG_A, asking, (thread) => thread.status === "idle");
    expect(readFileSync(join(worktree, "plan.txt"), "utf8")).toBe("a very different change");
  }, 60_000);

  it("never sends the console a full folder path (RUN-16)", async () => {
    const laptop = await computer();
    const project = await laptop.addProject("shop-front");
    const { runnerId } = await connectComputer(cloud, ana, laptop, "run16");
    const withProject = await startTurn(ana, runnerId, project.id, "change a file", [
      { write: "src/new.txt", content: "hello\n" },
      { say: "done" },
    ]);
    const withoutProject = await startTurn(ana, runnerId, null, "no project", [{ say: "done" }]);
    for (const id of [withProject, withoutProject]) {
      await cloud.waitForThread(ORG_A, id, (thread) => thread.status === "idle");
    }

    const read = (query: string) =>
      cloud.call(ana, "GET", `/api/managed/agent-chat?sessionId=${withProject}${query}`);
    const replies = {
      computers: await cloud.call(ana, "GET", "/api/managed/runners"),
      threads: await cloud.call(ana, "GET", "/api/managed/agent-chat"),
      thread: await read(""),
      "no project": await cloud.call(
        ana,
        "GET",
        `/api/managed/agent-chat?sessionId=${withoutProject}`
      ),
      files: await read("&workspaceFiles=1"),
      "one file": await read("&workspaceFile=src/new.txt"),
      changes: await read("&diffScope=branch"),
      "allow terminal": await cloud.chat(ana, {
        action: "pty_decide",
        sessionId: withProject,
        decision: "allow-once",
      }),
      terminal: await cloud.chat(ana, { action: "pty_create", sessionId: withProject }),
      preview: await read("&browser=1"),
    };
    for (const [name, reply] of Object.entries(replies)) {
      expect({ name, status: reply.status }, reply.text).toEqual({ name, status: 200 });
      // The shell's own prompt can print its folder; the fields around it may not.
      const answer = structuredClone(reply.body);
      if (answer.pty) {
        answer.pty.scrollback = "";
        answer.pty.chunks = [];
      }
      expect(JSON.stringify(answer), name).not.toContain(laptop.root);
    }
    const listed = (replies.computers.body.runners as { id: string; capabilities: unknown }[]).find(
      (row) => row.id === runnerId
    )!;
    expect(listed.capabilities).toMatchObject({
      projects: [{ id: project.id, name: "shop-front" }],
    });
    expect(replies.thread.body.session.workspaceLabel).toBe("shop-front");
    const runnerPosts = cloud.requests.filter((row) => row.path.startsWith("/api/runner/v1/"));
    const sent = runnerPosts.filter((row) => !row.body.includes('"terminal.output"'));
    expect(sent.some((row) => row.body.includes("shop-front"))).toBe(true);
    expect(sent.filter((row) => row.body.includes(laptop.root)).map((row) => row.body)).toEqual([]);
    const saved = [...readTree(cloud.home), ...(await allStateRows())].filter((file) =>
      file.text.includes(laptop.root)
    );
    expect(saved.map((file) => file.path.slice(cloud.home.length))).toEqual([]);
  }, 60_000);
});
