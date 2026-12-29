/**
 * T40 rows ACB-01, 02, 03, 05, 06, 13, 15, 16, 17 and 18, on Cloud.
 *
 * The console routes ask a paired computer to open a page. The runner there is
 * the real program, and the preview is a real Chromium it started.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  startScreenServer,
  type ScreenServer,
} from "../../../../e2e-cloud/helpers/agent-chat-screen";
import {
  agentPrompt,
  connectComputer,
  createTestComputer,
  descendantPids,
  openSockets,
  pidAlive,
  sleep,
  startTestConsole,
  waitFor,
  type ConsolePerson,
  type ConsoleReply,
  type OpenSocket,
  type TestComputer,
  type TestConsole,
} from "../../../../e2e-cloud/helpers/paired-computer";

const ORG = "org_preview_browser";
const REFUSED =
  "Open a discovered server from the list. The browser does not open other addresses.";

/** Every name lookup a Node program makes, written to a file. */
const LOG_LOOKUPS = `
const dns = require("node:dns");
const { appendFileSync } = require("node:fs");
for (const api of [dns, dns.promises]) {
  for (const name of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny"]) {
    const original = api[name];
    api[name] = function (host, ...rest) {
      appendFileSync(process.env.T40_LOOKUPS, host + "\\n");
      return original.call(this, host, ...rest);
    };
  }
}
`;

function lanAddress(): string {
  const found = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
  if (!found) throw new Error("This test needs a network address outside loopback.");
  return found;
}

describe("the preview browser on a paired computer", () => {
  let cloud: TestConsole;
  let screen: ScreenServer;
  let ana: ConsolePerson;
  let laptop: TestComputer;
  let runnerId: string;
  let projectId: string;
  let lookups: string;
  let outsideServer: Server;
  let outsideUrl: string;
  const outsideHits: string[] = [];

  beforeAll(async () => {
    outsideServer = createServer((req, res) => {
      outsideHits.push(req.url ?? "");
      res.end("outside");
    });
    await new Promise<void>((resolve) => outsideServer.listen(0, "0.0.0.0", resolve));
    const outside = outsideServer.address();
    if (!outside || typeof outside === "string") throw new Error("no port");
    outsideUrl = `http://${lanAddress()}:${outside.port}/`;

    // Short polls, so the console stops hearing from a computer soon after it is gone.
    cloud = await startTestConsole({
      orgIds: [ORG],
      env: { CLAWQL_RUNNER_COMMAND_WAIT_MS: "1000" },
    });
    screen = await startScreenServer(cloud);
    ana = await cloud.person({ orgId: ORG, name: "ana" });
    lookups = join(cloud.home, "lookups.log");
    const preload = join(cloud.home, "log-lookups.cjs");
    writeFileSync(lookups, "");
    writeFileSync(preload, LOG_LOOKUPS);
    laptop = await createTestComputer(cloud.url, {
      NODE_OPTIONS: `--require=${preload}`,
      T40_LOOKUPS: lookups,
      // What a customer's shell could hold. None of it is the browser's business.
      ALL_PROXY: "http://192.0.2.1:3128",
      GITHUB_TOKEN: "ghp_customertoken0123456789",
      AWS_SECRET_ACCESS_KEY: "customer-aws-secret",
      ANTHROPIC_API_KEY: "customer-model-key",
      SSH_AUTH_SOCK: "/tmp/customer-agent.sock",
    });
    laptop.installAgent("claude-agent-acp");
    projectId = (await laptop.addProject("shop")).id;
    ({ runnerId } = await connectComputer(cloud, ana, laptop, "ana-laptop"));
  }, 90_000);

  afterAll(async () => {
    await screen?.close();
    await laptop?.close();
    await cloud?.close();
    await new Promise<void>((resolve) => outsideServer.close(() => resolve()));
  });

  /** A thread whose agent started a server in the thread's folder and left it running. */
  async function threadWithServer(on: { runnerId: string; projectId: string | null }) {
    const server = `
      const { writeFileSync } = require("node:fs");
      const server = require("node:http").createServer((req, res) => {
        if (req.url === "/away") { res.writeHead(302, { location: ${JSON.stringify(outsideUrl)} }).end(); return; }
        res.setHeader("content-type", "text/html");
        res.end("<title>shop</title><body style='margin:0;background:#00ff00;height:100vh'></body>");
      });
      server.listen(0, "127.0.0.1", () => writeFileSync("server.json", JSON.stringify({ port: server.address().port, pid: process.pid })));
    `;
    const sent = await cloud.chat(ana, {
      prompt: agentPrompt("start the shop", [
        { write: "server.js", content: server },
        { run: "nohup setsid node server.js > /dev/null 2>&1 & sleep 1" },
        { say: "running" },
      ]),
      providerId: "claude",
      modelId: "Agent default",
      ...on,
    });
    expect(sent.status, sent.text).toBe(200);
    const id = sent.body.session.id as string;
    await cloud.waitForThread(ORG, id, (thread) => thread.status === "idle");
    const cwd = laptop.agentLog().findLast((row) => row.type === "started")!.cwd!;
    const { port, pid } = JSON.parse(
      await waitFor("the server", () => {
        try {
          return readFileSync(join(cwd, "server.json"), "utf8");
        } catch {
          return null;
        }
      })
    ) as { port: number; pid: number };
    return { id, port, pid };
  }

  const browser = (id: string, browserAction: string, body: Record<string, unknown> = {}) =>
    cloud.chat(ana, { action: "hosted_browser", sessionId: id, browserAction, ...body });

  async function openBrowser(id: string): Promise<void> {
    const allowed = await browser(id, "decide", { decision: "allow-once" });
    expect(allowed.status, allowed.text).toBe(200);
    const started = await browser(id, "start");
    expect(started.status, started.text).toBe(200);
    expect(started.body.running).toBe(true);
  }

  const chromium = () =>
    descendantPids(laptop.pid!)
      .map((pid) => {
        try {
          return { pid, args: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0") };
        } catch {
          return { pid, args: [] };
        }
      })
      .filter((row) => row.args.some((arg) => arg.startsWith("--user-data-dir=")));

  /** Run \`work\` and collect every address the runner and its browser talk to meanwhile. */
  async function watchingNetwork(work: () => Promise<ConsoleReply>) {
    const seen: OpenSocket[] = [];
    let running = true;
    const watch = (async () => {
      while (running) {
        const pids = [laptop.pid!, ...descendantPids(laptop.pid!)];
        seen.push(...openSockets(pids), ...openSockets(pids, ["/proc/net/udp", "/proc/net/udp6"]));
        await sleep(5);
      }
    })();
    const reply = await work();
    await sleep(500);
    running = false;
    await watch;
    const remotes = new Set(seen.map((socket) => socket.remote.replace(/:\d+$/, "")));
    const outside = [...remotes].filter(
      (host) => !/^(127\.|0\.0\.0\.0$|\[0000:0000:0000:0000:0000:0000:0000:000[01]\]$)/.test(host)
    );
    return { reply, outside, samples: seen.length };
  }

  it("opens a server from the discovered list and shows its page (ACB-01)", async () => {
    const thread = await threadWithServer({ runnerId, projectId });
    const page = await screen.open(ana);
    await page.getByTestId(`agent-chat-session-${thread.id}`).click();
    await page.getByTestId("agent-chat-pane-preview").click();

    // ACB-18: what the pane says about itself.
    const copy = await page.getByTestId("agent-chat-browser-limits").innerText();
    expect(copy).toContain(
      "It opens a server that is already listening in this thread, and does not start your app."
    );

    await page.getByTestId("agent-chat-preview-allow").click();
    await page.getByTestId("agent-chat-preview-start").click();
    const listed = page.getByTestId("agent-chat-browser-ports").getByRole("button");
    await listed.first().waitFor();
    expect(await listed.allInnerTexts()).toEqual([`Open :${thread.port}`]);
    await listed.first().click();
    await waitFor(
      "the thread to name the port",
      async () =>
        (await page.getByTestId("agent-chat-browser-url").innerText()) ===
        `http://127.0.0.1:${thread.port}/`
    );
    // The picture is the page: the whole body is green.
    const green = await waitFor("the page's picture", () =>
      page.getByTestId("agent-chat-browser-frame").evaluate((image) => {
        const picture = image as HTMLImageElement;
        if (!picture.naturalWidth) return null;
        const canvas = document.createElement("canvas");
        canvas.width = picture.naturalWidth;
        canvas.height = picture.naturalHeight;
        const context = canvas.getContext("2d")!;
        context.drawImage(picture, 0, 0);
        const [red, greenPart, blue] = context.getImageData(200, 200, 1, 1).data;
        return greenPart! > 240 && red! < 20 && blue! < 20;
      })
    );
    expect(green).toBe(true);
    expect(await page.locator("iframe").count()).toBe(0);
    await page.context().close();
    await browser(thread.id, "close");
  }, 90_000);

  it("refuses ports it did not discover, other hosts, logins, and names, without sending anything (ACB-02, 03, 05, 06)", async () => {
    const thread = await threadWithServer({ runnerId, projectId });
    await openBrowser(thread.id);
    const { port } = new URL(cloud.url);
    writeFileSync(lookups, "");

    const undiscovered = await browser(thread.id, "navigate", {
      url: `http://127.0.0.1:${port}/`,
    });
    expect(undiscovered).toMatchObject({
      status: 400,
      body: {
        error:
          "port_not_discovered: Open a discovered server from the list. The browser does not guess ports.",
      },
    });
    const refused = {
      metadata: "http://169.254.169.254/latest/meta-data/",
      "another host": outsideUrl,
      "a login in the address": `http://u:p@127.0.0.1:${thread.port}/`,
      "a name that means loopback": `http://localtest.me:${thread.port}/`,
      "a loopback name inside another name": `http://127.0.0.1.nip.io:${thread.port}/`,
    };
    for (const [name, url] of Object.entries(refused)) {
      const { reply, outside, samples } = await watchingNetwork(() =>
        browser(thread.id, "navigate", { url })
      );
      expect({ name, status: reply.status, error: reply.body.error }).toEqual({
        name,
        status: 400,
        error: REFUSED,
      });
      expect(samples).toBeGreaterThan(10);
      expect(outside, name).toEqual([]);
      expect((await browser(thread.id, "status")).body.url, name).toBe("about:blank");
    }
    expect(outsideHits).toEqual([]);
    expect(readFileSync(lookups, "utf8")).not.toMatch(/localtest|nip\.io/);
    // The record does work: the same preload sees a name this computer looks up.
    await laptop.shell(
      `node -e 'require("node:dns").lookup("control.localtest.me", () => {})' || true`
    );
    expect(readFileSync(lookups, "utf8")).toContain("control.localtest.me");
    // The address without the login is fine, so the login was the reason.
    const plain = await browser(thread.id, "navigate", { url: `http://127.0.0.1:${thread.port}/` });
    expect(plain.status, plain.text).toBe(200);
    await browser(thread.id, "close");
  }, 90_000);

  it("goes back to an empty page when the server redirects somewhere else (ACB-13)", async () => {
    const thread = await threadWithServer({ runnerId, projectId });
    await openBrowser(thread.id);
    const home = `http://127.0.0.1:${thread.port}/`;
    const loaded = await browser(thread.id, "navigate", { url: home });
    expect(loaded.body).toMatchObject({ url: home, title: "shop" });
    outsideHits.length = 0;

    const away = await browser(thread.id, "navigate", { url: `${home}away` });
    expect(away).toMatchObject({ status: 400, body: { error: REFUSED } });
    const after = await cloud.call(
      ana,
      "GET",
      `/api/managed/agent-chat?sessionId=${thread.id}&browser=1`
    );
    expect(after.body).toMatchObject({ running: true, url: "about:blank", title: null });
    expect(outsideHits).toEqual([]);
    await browser(thread.id, "close");
  }, 90_000);

  it("starts Chromium behind its own proxy, with no login or proxy settings (ACB-15)", async () => {
    const thread = await threadWithServer({ runnerId, projectId });
    await openBrowser(thread.id);
    const running = chromium();
    const main = running.find((row) => row.args.includes("--remote-debugging-port=0"))!;
    const flag = (name: string) =>
      main.args
        .filter((arg) => arg.startsWith(`${name}=`))
        .map((arg) => arg.slice(name.length + 1));

    const [proxy] = flag("--proxy-server");
    expect(proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const listening = openSockets([laptop.pid!]).filter((socket) => socket.listening);
    expect(
      listening.map((socket) => socket.local),
      "the proxy is the runner's own"
    ).toContain(proxy!.replace("http://", ""));
    expect(flag("--proxy-bypass-list")).toEqual(["<-loopback>"]);
    expect(flag("--webrtc-ip-handling-policy")).toEqual(["disable_non_proxied_udp"]);
    expect(flag("--force-webrtc-ip-handling-policy")).toEqual(["disable_non_proxied_udp"]);
    expect(flag("--remote-debugging-address")).toEqual(["127.0.0.1"]);

    // The runner has these. No browser process does.
    const names = (pid: number) =>
      readFileSync(`/proc/${pid}/environ`, "utf8")
        .split("\0")
        .map((row) => row.split("=")[0]!);
    const planted = ["ALL_PROXY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY"];
    expect(names(laptop.pid!)).toEqual(expect.arrayContaining([...planted, "SSH_AUTH_SOCK"]));
    for (const { pid } of running) {
      expect(
        names(pid).filter((name) => /proxy|token|secret|key|password|auth_sock|clawql/i.test(name))
      ).toEqual([]);
    }

    // The debug port, and everything else the browser opens, is on loopback only.
    const pids = [laptop.pid!, ...descendantPids(laptop.pid!)];
    // A packaged Chrome can add a folder of its own. The runner's is the one that counts.
    const profile = flag("--user-data-dir").find((dir) => dir.startsWith(laptop.runnerHome))!;
    const debugPort = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    const open = openSockets(pids).filter((socket) => socket.listening);
    expect(open.map((socket) => socket.local)).toContain(`127.0.0.1:${debugPort}`);
    expect(open.filter((socket) => !socket.local.startsWith("127.0.0.1:"))).toEqual([]);
    await browser(thread.id, "close");
    await waitFor("the browser to close", () => chromium().length === 0);
  }, 90_000);

  it("stops every server in the thread's folder when the thread closes (ACB-17)", async () => {
    const thread = await threadWithServer({ runnerId, projectId });
    const other = await threadWithServer({ runnerId, projectId });
    await openBrowser(thread.id);
    const status = await browser(thread.id, "status");
    expect((status.body.ports as { port: number }[]).map((row) => row.port)).toEqual([thread.port]);
    expect(pidAlive(thread.pid)).toBe(true);

    const closed = await cloud.chat(ana, { action: "delete_session", sessionId: thread.id });
    expect(closed.status, closed.text).toBe(200);
    await waitFor("the server to stop", () => !pidAlive(thread.pid));
    await waitFor("the browser to stop", () => chromium().length === 0);
    // Another thread's server is not touched.
    expect(pidAlive(other.pid)).toBe(true);
    await cloud.chat(ana, { action: "delete_session", sessionId: other.id });
    await waitFor("the other server to stop", () => !pidAlive(other.pid));
  }, 90_000);

  it("says the browser is unavailable, and shows nothing in its place (ACB-16)", async () => {
    const bare = await createTestComputer(cloud.url);
    try {
      bare.uninstall(
        ...["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"]
      );
      bare.installAgent("claude-agent-acp");
      const paired = await connectComputer(cloud, ana, bare, "no-chrome");
      const sent = await cloud.chat(ana, {
        prompt: agentPrompt("hello", [{ say: "hi" }]),
        providerId: "claude",
        modelId: "Agent default",
        runnerId: paired.runnerId,
      });
      const id = sent.body.session.id as string;
      await cloud.waitForThread(ORG, id, (thread) => thread.status === "idle");
      const page = await screen.open(ana);
      await page.getByTestId(`agent-chat-session-${id}`).click();
      await page.getByTestId("agent-chat-pane-preview").click();
      await page.getByTestId("agent-chat-preview-allow").click();
      await page.getByTestId("agent-chat-preview-start").click();
      const pane = page.getByTestId("agent-chat-changes");
      await pane.getByText("The browser is unavailable.").first().waitFor();
      const nothingElse = async () => {
        expect(await page.locator("iframe, embed, object").count()).toBe(0);
        expect(await page.getByTestId("agent-chat-browser-frame").count()).toBe(0);
      };
      await nothingElse();

      await bare.kill();
      await sleep(2_000);
      // The console calls a computer offline once it has been silent for 45 seconds.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 90_000 });
      await page.getByTestId("agent-chat-preview-offline").waitFor();
      expect(await page.getByTestId("agent-chat-preview-offline").innerText()).toBe(
        "Your computer is offline. Reconnect your computer to use the preview browser."
      );
      await nothingElse();
      await page.context().close();
    } finally {
      vi.useRealTimers();
      await bare.close();
    }
  }, 90_000);
});
