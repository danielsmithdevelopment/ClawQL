/**
 * T36 area 11 — script hidden in names, notes and file names, in a real browser.
 *
 * It needs a production build and Chrome, so it runs only when asked:
 *   CLAWQL_CONSOLE_SURFACE=managed NEXT_PUBLIC_CLAWQL_CONSOLE_SURFACE=managed npm run build
 *   T36_BROWSER=1 npx vitest run --config vitest.d6b-wire.config.ts src/t36-script-injection
 *
 * A member of a company saves script in everything they can name. Their admin then opens
 * every page. The first step proves that the same script does run when a page is unsafe.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parkMandateExecute } from "clawql-api";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { mintAccessTokenJwt } from "@/test-utils/d6b-wire-harness";
import {
  ORG_A,
  startTwoCompanyWorld,
  type PersonKey,
  type TwoCompanyWorld,
} from "@/test-utils/two-company-world";

const wanted = process.env.T36_BROWSER === "1";
const videoDir = process.env.T36_BROWSER_VIDEO_DIR;
const APP = fileURLToPath(new URL("..", import.meta.url));

/** Leaves an attribute, then an element, and runs three different ways. */
const script = (name: string) =>
  `${name}"'><img src=x onerror=alert(1)><svg onload=alert(2)><script>alert(3)</script>`;
/** File names lose their slashes, so this one has none. */
const fileScript = (name: string) => `${name}"'><img src=x onerror=alert(1)>.md`;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe.skipIf(!wanted)("script in names, notes and file names", () => {
  let w: TwoCompanyWorld;
  let origin: string;
  let server: ChildProcess;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  const ran: string[] = [];
  const serverLog: string[] = [];
  let threadId = "";
  let notePath = "";

  async function api(as: PersonKey, path: string, init: { body?: unknown; form?: FormData } = {}) {
    const sent = init.form ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    const res = await fetch(`${origin}${path}`, {
      method: sent ? "POST" : "GET",
      headers: {
        authorization: `Bearer ${w.tokens[as]}`,
        origin,
        ...(typeof sent === "string" ? { "content-type": "application/json" } : {}),
      },
      body: sent,
    });
    const text = await res.text();
    expect(res.status, `${path}: ${text}`).toBeLessThan(300);
    return JSON.parse(text) as Record<string, never>;
  }

  beforeAll(async () => {
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    w = await startTwoCompanyWorld({
      CLAWQL_CONSOLE_ORIGIN: origin,
      CLAWQL_PASSKEY_RP_ID: "localhost",
      CLAWQL_DASHBOARD_ALLOWED_HOSTS: "127.0.0.1",
      CLAWQL_WORM_LOCAL: undefined,
      CLAWQL_ERASURE_TOMBSTONES_PATH: join(tmpdir(), `t36-tombstones-${port}.json`),
    });
    server = spawn("npx", ["next", "start", "--port", String(port), "--hostname", "127.0.0.1"], {
      cwd: APP,
      env: process.env,
      detached: true,
    });
    for (const out of [server.stdout, server.stderr]) {
      out?.on("data", (part: Buffer) => serverLog.push(part.toString()));
    }
    await vi.waitFor(
      async () => {
        if (!(await fetch(`${origin}/api/healthz`)).ok)
          throw new Error(serverLog.join("").slice(-1500));
      },
      { timeout: 60_000, interval: 500 }
    );

    for (const key of ["a.admin", "a.member2"] as const) {
      const user = w.stub.users.get(w.tokens[key])!;
      user.user_metadata = { full_name: script(`person-${key.slice(2)}`) };
    }

    // What an ordinary member can name.
    const upload = new FormData();
    upload.set("visibility", "org");
    upload.set(
      "file",
      new File(
        [
          `# ${script("note-heading")}\n\n${script("note-body")}\n\n[note-link](javascript:alert(4))\n`,
        ],
        fileScript("filename"),
        { type: "text/markdown" }
      )
    );
    notePath = (await api("a.member2", "/api/managed/memory", { form: upload })).notePath;
    await api("a.admin", "/api/managed/connections", {
      body: {
        action: "add_account",
        providerId: "github",
        secret: "ghp_t36browsersecret0001",
        handle: script("account-handle"),
      },
    });

    // What only an admin can name, which every member then sees.
    await api("a.admin", "/api/managed/keys", { body: { name: script("key-name") } });
    await api("a.admin", "/api/managed/settings", { body: { name: script("company-name") } });

    // What an agent or its computer can name.
    const answer = [
      script("agent-text"),
      `# ${script("agent-heading")}`,
      "[agent-link](javascript:alert(5)) [agent-data](data:text/html,<script>alert(6)</script>)",
      `[agent-title](https://example.com/"onmouseover="alert(7))`,
      `| ${script("agent-table")} |\n| --- |\n| <img src=x onerror=alert(8)> |`,
      `\`\`\`${'js"><img src=x onerror=alert(9)>'}\n${script("agent-code")}\n\`\`\``,
    ].join("\n\n");
    const thread = await w.seedThread("a.admin", {
      title: script("thread-title"),
      pullRequest: {
        url: "javascript:alert(10)",
        title: script("pr-title"),
        branch: script("pr-branch"),
        base: "main",
        number: 7,
      },
    } as never);
    const { mutateAgentChatJournalEffect, appendAgentChatMessage } =
      await import("@/lib/managed/live/agent-session-journal");
    const { Effect } = await import("effect");
    await Effect.runPromise(
      mutateAgentChatJournalEffect({
        orgId: ORG_A,
        mutate: (rows) => ({
          sessions: rows.map((row) =>
            row.id === thread.id ? appendAgentChatMessage(row, "agent", answer) : row
          ),
          result: null,
        }),
      })
    );
    threadId = thread.id;
    const { runnerId } = await w.seedRunner("a.member2");
    await api("a.member2", "/api/managed/runners", {
      body: { action: "rename", runnerId, label: script("computer-name") },
    });
    await parkMandateExecute({
      operationId: script("change-name"),
      args: { id: script("change-value") },
      risk: { level: "HIGH", policy: "mandate", source: "spec-default", reason: script("reason") },
      home: join(w.home, "orgs", ORG_A),
      orgId: ORG_A,
    } as never);

    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ channel: "chrome" });
    const size = { width: 1600, height: 1400 };
    if (videoDir) mkdirSync(videoDir, { recursive: true });
    context = await browser.newContext({
      viewport: size,
      ...(videoDir ? { recordVideo: { dir: videoDir, size } } : {}),
    });
    await context.addInitScript(() => {
      window.addEventListener("mousemove", (event) => {
        let dot = document.getElementById("t36-cursor");
        if (!dot) {
          dot = document.createElement("div");
          dot.id = "t36-cursor";
          dot.style.cssText =
            "position:fixed;z-index:2147483647;width:18px;height:18px;margin:-9px 0 0 -9px;" +
            "border-radius:50%;background:#e11d48aa;border:2px solid #fff;pointer-events:none";
          document.documentElement.append(dot);
        }
        dot.style.left = `${event.clientX}px`;
        dot.style.top = `${event.clientY}px`;
      });
    });
    page = await context.newPage();
    page.on("dialog", (dialog) => {
      ran.push(`${new URL(page.url()).pathname}: ${dialog.message()}`);
      void dialog.dismiss();
    });
    await context.addCookies([
      { name: "sb-access-token", value: w.tokens["a.admin"], url: origin, httpOnly: true },
    ]);
  }, 240_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    if (server?.pid) process.kill(-server.pid);
    await w?.close();
  });

  async function open(path: string): Promise<string> {
    await page.goto(`${origin}${path}`, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await page.mouse.move(400, 200);
    await page.mouse.move(700, 420, { steps: 12 });
    await page.waitForTimeout(500);
    return page.evaluate(() =>
      [
        document.body.innerText,
        ...[...document.querySelectorAll("input, textarea")].map(
          (field) => (field as HTMLInputElement).value
        ),
      ].join("\n")
    );
  }

  /** Elements that could only come from our text being read as HTML. */
  const planted = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("*")].flatMap((el) =>
        [...el.attributes]
          .filter(
            (a) =>
              /^on(error|load|mouseover)$/i.test(a.name) ||
              (/^(href|src|action|formaction|xlink:href)$/i.test(a.name) &&
                /^\s*(javascript|data:text\/html|vbscript)/i.test(a.value) &&
                // React swaps a javascript: link for one that only throws.
                !a.value.includes("React has blocked a javascript: URL"))
          )
          .map((a) => `<${el.tagName.toLowerCase()} ${a.name}=${a.value.slice(0, 60)}>`)
      )
    );

  it("control: the same text runs when a page writes it as HTML", async () => {
    await open("/profile");
    await page.evaluate((html) => {
      const box = document.createElement("div");
      box.innerHTML = html;
      document.body.append(box);
    }, script("control"));
    await expect.poll(() => ran.length).toBeGreaterThan(0);
    expect(await planted()).not.toEqual([]);
    ran.length = 0;
  }, 60_000);

  const pages: ReadonlyArray<[string, () => string, readonly string[]]> = [
    ["home", () => "/", ["change-name"]],
    ["review", () => "/review", ["change-name"]],
    ["documents", () => "/documents", ["filename_img"]],
    ["memory", () => "/memory", ["filename_img", "note-body"]],
    [
      "one note",
      () => `/memory?note=${encodeURIComponent(notePath)}`,
      ["filename_img", "note-heading", "note-body"],
    ],
    [
      "a thread",
      () => `/agent-chat?session=${encodeURIComponent(threadId)}`,
      ["thread-title", "agent-text", "agent-heading", "agent-table", "agent-code"],
    ],
    ["connections and keys", () => "/connections", ["account-handle"]],
    ["devices", () => "/devices", []],
    ["computers", () => "/agent-chat/setup", ["computer-name"]],
    ["team", () => "/team", []],
    ["profile", () => "/profile", ["person-admin"]],
    ["settings", () => "/settings", ["company-name"]],
    ["gateway", () => "/gateway", []],
    ["audit", () => "/console/audit", []],
    ["usage", () => "/usage", []],
    ["secrets", () => "/secrets", []],
    ["automations", () => "/automations", []],
    ["sessions", () => "/sessions", []],
    ["skills", () => "/skills", []],
    ["local models", () => "/local-inference", []],
    [
      "sign-in with script in the address",
      () => `/login?error=${encodeURIComponent(script("login-error"))}&next=javascript:alert(11)`,
      [],
    ],
    [
      "invitation with script in the address",
      () => `/invite?token=${encodeURIComponent(script("t"))}`,
      [],
    ],
  ];

  it.each(pages)(
    "%s shows it as text",
    async (_name, path, shown) => {
      const text = await open(path());
      if (process.env.T36_BROWSER_DEBUG) {
        const marks = [...new Set(text.match(/[a-z-]+(?="'>)/g) ?? [])];
        console.log(path().slice(0, 40), page.url().slice(origin.length, 60), marks.join(","));
        await page.screenshot({ path: `${process.env.T36_BROWSER_DEBUG}/${_name}.png` });
      }
      for (const mark of shown) expect(text, `${mark} is on the page`).toContain(mark);
      expect(await planted()).toEqual([]);
      expect(ran).toEqual([]);
    },
    60_000
  );

  it("API key names show as text", async () => {
    await open("/connections");
    const tab = page.getByText(/^Keys\b/).first();
    await tab.hover();
    await tab.click();
    await page.getByText("key-name").first().waitFor();
    expect(await planted()).toEqual([]);
    expect(ran).toEqual([]);
  }, 60_000);

  it("the sign-in page does not repeat words from its address", async () => {
    const text = await open(`/login?error=${encodeURIComponent("Locked. Call 555-0100")}`);
    expect(text).toContain("Could not sign in");
    expect(text).not.toContain("555-0100");
  }, 60_000);

  it("a link with a stranger's sign-in does not replace the signed-in person", async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: "user-b-member", iat: now, auth_time: now, exp: now + 3600 };
    const stranger = mintAccessTokenJwt({ ...claims, session_id: "s", aud: "authenticated" });
    w.stub.users.set(stranger, w.stub.users.get(w.tokens["b.member"])!);
    await page.goto(`${origin}/auth/confirm#access_token=${stranger}`);
    await page.getByText("already signed in as another person").waitFor();
    expect((await context.cookies()).map((cookie) => cookie.value)).not.toContain(stranger);
    expect(await open("/profile")).toContain("person-admin");
  }, 60_000);

  it("the uploaded file is downloaded, not opened as a page", async () => {
    const res = await context.request.get(
      `${origin}/api/managed/documents/original?notePath=${encodeURIComponent(notePath)}&download=1`
    );
    expect(res.status()).toBe(200);
    expect(res.headers()["content-disposition"]).toMatch(/^attachment/);
    expect(res.headers()["x-content-type-options"]).toBe("nosniff");
    expect(res.headers()["content-type"]).not.toContain("html");
  });
});
