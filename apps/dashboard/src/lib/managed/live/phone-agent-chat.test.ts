/**
 * T40 (ACM): the phone app's Agent Chat screen against a real console.
 *
 * The screen, session provider and API client are the phone app's own files, run
 * in Chromium with plain HTML in place of the native widgets. The console routes
 * and the paired computer are real. A real phone is still a manual check.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";

import { chromium, type Browser, type Page } from "@playwright/test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startPhoneApp } from "../../../../test-utils/phone-app/server";
import {
  startPairedConsole,
  waitFor,
  type PairedConsole,
} from "../../../../test-utils/paired-computer-harness";

const ORG = "org_phone_app";

const ASK = `
  const option = await ask("Save notes.txt", { path: "notes.txt" });
  if (option === "allow-once") fs.appendFileSync("notes.txt", "written\\n");
  say("answer " + option);
`;

// The dashboard unit-test job does not install Playwright browsers.
// console-anti-demo.yml installs Chromium and runs this file.
describe.skipIf(!existsSync(chromium.executablePath()))("T40 Agent Chat on the phone", () => {
  let cloud: PairedConsole;
  let phone: Awaited<ReturnType<typeof startPhoneApp>>;
  let browser: Browser;
  let model: Server;
  let modelCalls = 0;

  beforeEach(async () => {
    modelCalls = 0;
    model = createServer((req, res) => {
      if (req.method === "POST") modelCalls += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "Hello from the model" } }] }));
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("no port");
    cloud = await startPairedConsole({
      orgId: ORG,
      env: { CLAWQL_OPENAI_BASE_URL: `http://127.0.0.1:${address.port}` },
    });
    phone = await startPhoneApp(cloud.url);
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterEach(async () => {
    await browser?.close();
    await phone?.close();
    await cloud?.close();
    model?.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
  });

  const keyFile = () => join(cloud.home, "orgs", ORG, "vault", "providers.json");
  const saveKey = async () => {
    await mkdir(dirname(keyFile()), { recursive: true });
    await writeFile(keyFile(), JSON.stringify({ openaiApiKey: "sk-org-key-for-phone-test" }));
  };
  const openOnPhone = async (thread: string): Promise<Page> => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(phone.threadUrl({ thread, token: cloud.ownerToken }));
    await page.getByTestId("agent-chat-composer").waitFor({ timeout: 30_000 });
    return page;
  };
  const sendFromPhone = async (page: Page, text: string) => {
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().endsWith("/api/managed/agent-chat")
    );
    await page.getByTestId("agent-chat-composer-input").fill(text);
    await page.getByTestId("agent-chat-send").click();
    const response = await answered;
    return {
      status: response.status(),
      body: (await response.json()) as Record<string, unknown>,
      sent: response.request().postDataJSON() as Record<string, unknown>,
    };
  };
  const parked = (sessionId: string) =>
    waitFor("the agent to ask for permission", async () => {
      const thread = await cloud.session(sessionId);
      return thread.status === "waiting_approval" && thread.pendingPermission ? thread : null;
    });

  it("ACM-02 refuses a reply for an agent the thread no longer uses, as the web console does", async () => {
    const computer = await cloud.pairComputer({ turns: { go: `say("done");` } });
    const thread = await cloud.turn({ prompt: "run:go" });
    const page = await openOnPhone(thread.id);

    await saveKey();
    const changed = await cloud.post({
      prompt: "Carry on here",
      sessionId: thread.id,
      providerId: "openai",
      modelId: "gpt-4o",
      changeAgent: true,
    });
    expect(changed.status).toBe(200);
    const before = await cloud.settled(thread.id);
    expect(before.providerId).toBe("openai");
    const prompts = () => computer.agentLog().filter((row) => row.event === "prompt").length;
    const promptsBefore = prompts();

    const answer = await sendFromPhone(page, "run:go from the phone");
    expect(answer.sent).toMatchObject({ sessionId: thread.id, providerId: "opencode" });
    expect(answer.sent).not.toHaveProperty("changeAgent");
    expect(answer.status).toBe(400);
    expect(await cloud.post(answer.sent)).toEqual({ status: answer.status, body: answer.body });

    const shown = page.getByTestId("agent-chat-thread-error");
    await shown.waitFor();
    expect(await shown.textContent()).toBe(
      "This thread stays with its provider. Choose Change agent to switch."
    );
    // The message is still there to copy or send again.
    expect(await page.getByTestId("agent-chat-composer-input").inputValue()).toBe(
      "run:go from the phone"
    );
    const after = await cloud.session(thread.id);
    expect(after.providerId).toBe("openai");
    expect(after.messages).toEqual(before.messages);
    expect(prompts()).toBe(promptsBefore);
    expect(modelCalls).toBe(1);
  }, 90_000);

  it("ACM-03 shows Add your API key, and sends nothing, when the organization has no key", async () => {
    await saveKey();
    const started = await cloud.post({
      prompt: "Hello",
      providerId: "openai",
      modelId: "gpt-4o",
    });
    expect(started.status).toBe(200);
    const thread = await cloud.settled((started.body.session as { id: string }).id);
    expect(modelCalls).toBe(1);
    await rm(keyFile());

    const page = await openOnPhone(thread.id);
    const answer = await sendFromPhone(page, "Are you still there?");
    expect(answer.sent).toMatchObject({ providerId: "openai" });

    const shown = page.getByTestId("agent-chat-thread-error");
    await shown.waitFor();
    expect(await shown.textContent()).toBe("Add your API key");
    expect(await page.getByTestId("agent-chat-thread-note").count()).toBe(0);
    const added = (rows: unknown) =>
      (rows as { role: string; text: string }[])
        .slice(-2)
        .map(({ role, text }) => ({ role, text }));
    const expected = [
      { role: "operator", text: "Are you still there?" },
      { role: "system", text: "Add your API key" },
    ];
    expect(added((answer.body.session as { messages: unknown }).messages)).toEqual(expected);
    expect(await page.getByTestId("agent-chat-messages").textContent()).toContain(
      "SystemAdd your API key"
    );

    // The same message from the web console gets the same answer.
    const web = await cloud.post(answer.sent);
    expect(web.status).toBe(answer.status);
    expect(added((web.body.session as { messages: unknown }).messages)).toEqual(expected);
    expect(modelCalls).toBe(1);
  }, 90_000);

  it("ACM-04 allows once, rejects and cancels next to the composer", async () => {
    const computer = await cloud.pairComputer({ turns: { ask: ASK, go: `say("done");` } });
    const answers = () =>
      computer
        .agentLog()
        .filter((row) => row.event === "answer")
        .map((row) => row.option);
    const notes = (sessionId: string) => join(computer.worktree(sessionId), "notes.txt");
    const press = async (button: string, note: string): Promise<string> => {
      const thread = await parked((await cloud.send({ prompt: "run:ask" })).id);
      const page = await openOnPhone(thread.id);
      for (const id of ["allow-once", "reject-once", "cancel", "composer-input", "send"]) {
        await page.getByTestId(`agent-chat-${id}`).waitFor({ timeout: 5_000 });
      }
      // A half-written reply must survive the decision.
      await page.getByTestId("agent-chat-composer-input").fill("run:go next");
      await page.getByTestId(button).click();
      await page.getByTestId("agent-chat-thread-note").waitFor();
      expect(await page.getByTestId("agent-chat-thread-note").textContent()).toBe(note);
      expect(await page.getByTestId("agent-chat-pending").count()).toBe(0);
      await cloud.settled(thread.id);

      const input = page.getByTestId("agent-chat-composer-input");
      expect(await input.inputValue()).toBe("run:go next");
      expect((await sendFromPhone(page, "run:go next")).status).toBe(200);
      const next = await cloud.settled(thread.id);
      expect(next.messages.at(-1)).toMatchObject({ role: "agent", text: "done" });
      await page.getByText("done", { exact: true }).waitFor({ timeout: 10_000 });
      await page.close();
      return thread.id;
    };

    const allowed = await press("agent-chat-allow-once", "Allowed once.");
    expect(answers()).toEqual(["allow-once"]);
    expect(readFileSync(notes(allowed), "utf8")).toBe("written\n");

    const rejected = await press("agent-chat-reject-once", "Rejected.");
    expect(answers()).toEqual(["allow-once", "reject-once"]);
    expect(existsSync(notes(rejected))).toBe(false);

    const cancelled = await press("agent-chat-cancel", "Turn cancelled.");
    expect(existsSync(notes(cancelled))).toBe(false);
    expect((await cloud.session(cancelled)).messages.map((row) => row.text)).not.toContain(
      "answer allow-once"
    );
  }, 120_000);
});
