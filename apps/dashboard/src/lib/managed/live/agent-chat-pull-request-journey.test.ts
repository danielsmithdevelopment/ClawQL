/**
 * T40 rows ACW-05, 07, 08, 09, 10 and 12, on Cloud.
 *
 * The runner is the real program on its own computer, the repository is private
 * and answers over https, and GitHub's API is a local server.
 */
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  startScreenServer,
  type ScreenServer,
} from "../../../../e2e-cloud/helpers/agent-chat-screen";
import {
  agentPrompt,
  connectComputer,
  createTestComputer,
  git,
  sleep,
  startTestConsole,
  waitFor,
  type AgentStep,
  type ConsolePerson,
  type TestComputer,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";
import {
  startPrivateGitHost,
  type PrivateGitHost,
} from "../../../../e2e-cloud/helpers/private-git-host";
import type { AgentChatSession } from "@/lib/managed/live/agent-session-journal";

const ORG = "org_pull_requests";
const REPO = "acme/shop";
const WEBHOOK_SECRET = "t40-webhook-secret";

describe("pull requests from a paired computer", () => {
  let github: PrivateGitHost;
  let cloud: TestConsole;
  let screen: ScreenServer;
  let laptop: TestComputer;
  let ana: ConsolePerson;
  let runnerId: string;
  let projectId: string;
  let project: string;
  let vault: string;

  beforeAll(async () => {
    github = await startPrivateGitHost();
    github.addRepository(REPO, { "README.md": "shop\n" });
    cloud = await startTestConsole({
      orgIds: [ORG],
      env: {
        CLAWQL_GITHUB_API_URL: github.apiUrl,
        CLAWQL_AGENT_CHAT_GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
        // Opening a pull request needs a passkey. The harness proof stands in for one.
        CLAWQL_E2E_HARNESS: "1",
      },
    });
    vault = join(cloud.home, "orgs", ORG, "vault");
    ana = await cloud.person({ orgId: ORG, name: "ana" });
    screen = await startScreenServer(cloud);

    laptop = await createTestComputer(cloud.url, github.gitEnv);
    laptop.installAgent("claude-agent-acp");
    // The customer's own GitHub login, kept by git on their computer.
    writeFileSync(
      join(laptop.userHome, ".gitconfig"),
      "[credential]\n\thelper = store\n[user]\n\tname = Ana\n\temail = ana@example.test\n"
    );
    writeFileSync(
      join(laptop.userHome, ".git-credentials"),
      `https://x-access-token:${github.token}@github.com\n`,
      { mode: 0o600 }
    );
    const made = await laptop.addProject("shop");
    project = made.folder;
    projectId = made.id;
    git(project, laptop.userHome, "remote", "add", "origin", `https://github.com/${REPO}.git`);
    await laptop.shell(`cd "${project}" && git fetch -q origin && git reset -q --hard origin/main`);
    ({ runnerId } = await connectComputer(cloud, ana, laptop, "ana-laptop"));
  }, 120_000);

  afterAll(async () => {
    await screen?.close();
    await laptop?.close();
    await cloud?.close();
    await github?.close();
  });

  beforeEach(async () => {
    await mkdir(vault, { recursive: true });
    await writeFile(join(vault, "providers.json"), JSON.stringify({ githubToken: github.token }));
    github.checks.length = 0;
  });

  async function turn(steps: readonly AgentStep[], sessionId?: string): Promise<AgentChatSession> {
    const sent = await cloud.chat(ana, {
      prompt: agentPrompt("change the shop", steps),
      providerId: "claude",
      modelId: "Agent default",
      ...(sessionId ? { sessionId } : { runnerId, projectId }),
    });
    expect(sent.status, sent.text).toBe(200);
    return cloud.waitForThread(ORG, sent.body.session.id, (thread) => thread.status === "idle");
  }

  const ask = (sessionId: string, title: string) =>
    cloud.chat(ana, {
      action: "open_pull_request",
      sessionId,
      title,
      body: `Text for ${title}`,
      branch: `ontologiql/${title.replaceAll(" ", "-")}`,
    });

  const allow = (thread: AgentChatSession) =>
    cloud.chat(ana, {
      action: "decide_permission",
      permissionId: thread.pendingPermission!.id,
      decision: "allow-once",
      argumentDigest: thread.pendingPermission!.argumentDigest,
      approvalProof: "e2e-passkey",
    });

  async function openedPullRequest(title: string, steps: readonly AgentStep[]) {
    const thread = await turn(steps);
    const parked = await ask(thread.id, title);
    expect(parked.status, parked.text).toBe(200);
    const opened = await allow(parked.body.session);
    expect(opened.status, opened.text).toBe(200);
    return opened.body.session as AgentChatSession;
  }

  it("shows what will be opened, pushes from the computer, and opens one pull request (ACW-09)", async () => {
    const thread = await turn([
      { write: "src/price.txt", content: "10\n" },
      { write: "README.md", content: "shop, cheaper\n" },
    ]);
    const requestsBefore = github.requests.length;
    const page = await screen.open(ana);
    await page.getByTestId(`agent-chat-session-${thread.id}`).click();
    const parked = await ask(thread.id, "lower the price");
    expect(parked.status, parked.text).toBe(200);
    const shown = page.getByTestId("agent-chat-pr-approval");
    await shown.waitFor();
    expect((await shown.innerText()).split("\n").filter(Boolean)).toEqual([
      "Repository",
      REPO,
      "Branch",
      "ontologiql/lower-the-price → main",
      "Title",
      "lower the price",
      "Text",
      "Text for lower the price",
      "Files (2)",
      "README.md",
      "src/price.txt",
    ]);
    await page.context().close();
    // Nothing is on GitHub until the person approves.
    expect(github.git(REPO, "branch", "--list").trim()).toBe("* main");
    expect(github.pulls).toEqual([]);

    const opened = await allow(parked.body.session);
    expect(opened.status, opened.text).toBe(200);
    expect(opened.body.session.pullRequest.url).toBe(`https://github.com/${REPO}/pull/1`);
    expect(github.pulls).toEqual([
      {
        number: 1,
        repository: REPO,
        title: "lower the price",
        body: "Text for lower the price",
        head: "ontologiql/lower-the-price",
        base: "main",
      },
    ]);
    expect(
      github
        .git(REPO, "diff", "--name-only", "main", "ontologiql/lower-the-price")
        .trim()
        .split("\n")
    ).toEqual(["README.md", "src/price.txt"]);
    expect(github.git(REPO, "show", "ontologiql/lower-the-price:src/price.txt")).toBe("10\n");

    // The push came from the computer's git, with the customer's login.
    const pushes = github.requests
      .slice(requestsBefore)
      .filter((row) => row.path === `/${REPO}.git/git-receive-pack`);
    expect(pushes).toEqual([{ path: `/${REPO}.git/git-receive-pack`, authorized: true }]);
    const proof = laptop.agentLog().find((row) => row.type === "started")!.cwd!;
    expect(proof.startsWith(laptop.runnerHome)).toBe(true);

    const again = await allow(parked.body.session);
    expect(again.status).toBe(404);
    expect(github.pulls).toHaveLength(1);
  }, 90_000);

  it("refuses after a file or the title changes, and asks again for the new contents (ACW-10)", async () => {
    const thread = await turn([{ write: "stock.txt", content: "five\n" }]);
    const worktree = laptop.agentLog().findLast((row) => row.type === "started")!.cwd!;
    const parked = (await ask(thread.id, "count the stock")).body.session as AgentChatSession;
    const approved = JSON.parse(parked.pendingPermission!.argumentsJson!) as { files: string[] };
    expect(approved.files).toEqual(["stock.txt"]);
    const pulls = github.pulls.length;

    writeFileSync(join(worktree, "stock.txt"), "five thousand\n");
    const changedFile = await allow(parked);
    expect(changedFile.status).toBeGreaterThanOrEqual(400);
    expect(changedFile.body.error).toMatch(/changed (after|since)|approve/i);
    const branches = () => github.git(REPO, "branch", "--list");
    expect(branches()).not.toContain("count-the-stock");
    expect(github.pulls).toHaveLength(pulls);
    const refused = await cloud.thread(ORG, thread.id);
    expect(refused.pullRequest).toBeNull();

    // The old request has to be answered before a new one, and it is a new question.
    const reject = await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: parked.pendingPermission!.id,
      decision: "reject-once",
      argumentDigest: parked.pendingPermission!.argumentDigest,
    });
    expect(reject.status, reject.text).toBe(200);
    const again = (await ask(thread.id, "count the stock")).body.session as AgentChatSession;
    expect(again.status).toBe("waiting_approval");
    expect(again.pendingPermission!.id).not.toBe(parked.pendingPermission!.id);
    expect(again.pendingPermission!.argumentDigest).not.toBe(
      parked.pendingPermission!.argumentDigest
    );

    // Changing only the title makes yesterday's yes useless too.
    const otherTitle = await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: again.pendingPermission!.id,
      decision: "allow-once",
      argumentDigest: parked.pendingPermission!.argumentDigest,
      approvalProof: "e2e-passkey",
    });
    expect(otherTitle.status).toBe(400);
    expect(branches()).not.toContain("count-the-stock");
    expect((await cloud.thread(ORG, thread.id)).status).toBe("waiting_approval");

    const opened = await allow(again);
    expect(opened.status, opened.text).toBe(200);
    expect(github.git(REPO, "show", "ontologiql/count-the-stock:stock.txt")).toBe(
      "five thousand\n"
    );
    expect(github.pulls).toHaveLength(pulls + 1);
  }, 90_000);

  it("pushes the branch and shows the link when GitHub is not connected (ACW-12)", async () => {
    await rm(join(vault, "providers.json"));
    const thread = await turn([{ write: "hours.txt", content: "9 to 5\n" }]);
    const pulls = github.pulls.length;
    const parked = await ask(thread.id, "opening hours");
    const page = await screen.open(ana);
    await page.getByTestId(`agent-chat-session-${thread.id}`).click();
    const done = await allow(parked.body.session);
    expect(done.status, done.text).toBe(200);
    expect(done.body.session.status).toBe("done");
    expect(done.body.session.pendingPermission).toBeNull();
    expect(done.body.session.pullRequest).toBeNull();
    expect(github.git(REPO, "show", "ontologiql/opening-hours:hours.txt")).toBe("9 to 5\n");
    expect(github.pulls).toHaveLength(pulls);

    const link = page.locator(`a[href^="https://github.com/${REPO}/compare/"]`);
    await link.first().waitFor();
    expect(await link.first().getAttribute("href")).toBe(
      `https://github.com/${REPO}/compare/main...ontologiql/opening-hours?expand=1`
    );
    expect(await page.getByTestId("agent-chat-transcript").innerText()).toContain(
      "GitHub is not connected, so open the pull request yourself"
    );
    await page.context().close();
  }, 90_000);

  function failedCheck(pullRequest: number, id: number) {
    const body = JSON.stringify({
      action: "completed",
      check_run: {
        id,
        name: "unit tests",
        status: "completed",
        conclusion: "failure",
        head_sha: "c".repeat(40),
        pull_requests: [{ number: pullRequest }],
      },
      repository: { name: "shop", full_name: REPO, owner: { login: "acme" } },
    });
    return fetch(`${cloud.url}/api/webhooks/github/agent-chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "check_run",
        "x-hub-signature-256": `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex")}`,
      },
      body,
    });
  }

  it("starts a turn when a check fails on an idle thread, and still asks before a tool (ACW-05)", async () => {
    const thread = await openedPullRequest("follow up", [{ write: "f.txt", content: "f\n" }]);
    // What the agent does whenever a prompt has no steps: ask before it changes anything.
    laptop.answerWith([
      { say: "looking at the check. " },
      { ask: "Update f", path: "f.txt", content: "fixed\n" },
    ]);
    const prompts = () => laptop.agentLog().filter((row) => row.type === "prompt");
    const before = prompts().length;
    expect(["idle", "done"]).toContain((await cloud.thread(ORG, thread.id)).status);

    expect((await failedCheck(thread.pullRequest!.number!, 501)).status).toBe(200);
    const waiting = await cloud.waitForThread(
      ORG,
      thread.id,
      (current) => current.status === "waiting_approval"
    );
    expect(prompts().slice(before)).toHaveLength(1);
    expect(prompts().at(-1)!.text).toContain('Failed check names: "unit tests"');
    expect(waiting.queued).toEqual([]);
    expect(waiting.permissionPolicy).toBe("approval-required");
    expect(waiting.pendingPermission?.prompt).toBe("Update f");
    await sleep(1_000);
    expect(laptop.agentLog().filter((row) => row.type === "answer")).toHaveLength(0);

    await cloud.chat(ana, {
      action: "decide_permission",
      permissionId: waiting.pendingPermission!.id,
      decision: "reject-once",
      argumentDigest: waiting.pendingPermission!.argumentDigest,
    });
    await cloud.waitForThread(ORG, thread.id, (current) => current.status === "idle");
    expect(laptop.agentLog().findLast((row) => row.type === "answer")?.option).toBe("reject-once");
    laptop.answerWith(null);
  }, 90_000);

  it("stops watching a thread that was closed (ACW-07)", async () => {
    const thread = await openedPullRequest("closed later", [{ write: "c.txt", content: "c\n" }]);
    const closed = await cloud.chat(ana, { action: "delete_session", sessionId: thread.id });
    expect(closed.status).toBe(200);
    const prompts = laptop.agentLog().filter((row) => row.type === "prompt").length;
    github.checks.push({ name: "unit tests", status: "completed", conclusion: "failure" });

    const hook = await failedCheck(thread.pullRequest!.number!, 701);
    expect(hook.status).toBe(200);
    expect(await hook.json()).toMatchObject({ matched: 0 });
    const poll = await cloud.chat(ana, { action: "watch_pull_request", sessionId: thread.id });
    expect(poll.status).toBe(404);
    await sleep(1_500);
    expect(laptop.agentLog().filter((row) => row.type === "prompt")).toHaveLength(prompts);
    const journal = await cloud.deletedThread(ORG, thread.id);
    expect(JSON.stringify(journal)).not.toContain("unit tests");
    expect(journal.queued).toEqual([]);
  }, 90_000);

  it("stops asking GitHub about a thread when the person leaves it (ACW-08)", async () => {
    github.checks.push({ name: "slow", status: "in_progress", conclusion: null });
    const thread = await openedPullRequest("watched", [{ write: "w.txt", content: "w\n" }]);
    const polls = () =>
      cloud.requests.filter(
        (row) => row.body.includes("watch_pull_request") && row.body.includes(thread.id)
      ).length;
    const page = await screen.open(ana);
    await page.getByTestId(`agent-chat-session-${thread.id}`).click();
    // The page asks again every 8 seconds while the thread is open.
    // A poll is counted when the request arrives, before the page shows the result.
    await waitFor("two polls", () => polls() >= 2, 15_000);
    const panel = page.getByTestId("agent-chat-pr-checks");
    await waitFor(
      "pending checks on the page",
      async () => (await panel.innerText()) === "GitHub checks: pending",
      15_000
    );
    expect(await panel.innerText()).toBe("GitHub checks: pending");

    await page.getByTestId("agent-chat-new").click();
    await sleep(500);
    const left = polls();
    await sleep(10_000);
    expect(polls()).toBe(left);

    // The screen says it asks GitHub, and does not say that GitHub tells it.
    await page.getByTestId(`agent-chat-session-${thread.id}`).click();
    await waitFor("polling to start again", () => polls() > left, 10_000);
    expect(await page.locator("body").innerText()).not.toMatch(/webhook (received|delivered)/i);
    await page.context().close();
  }, 90_000);
});
