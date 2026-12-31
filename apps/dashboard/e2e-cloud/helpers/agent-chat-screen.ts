/**
 * T40 harness: the Agent Chat screen in a real browser, answered by the real
 * console routes from `paired-computer.ts`.
 */
import path from "node:path";

import { chromium, type Browser, type Page } from "@playwright/test";
import { resolveHostedChromiumPath } from "clawql-agents";
import { createServer, type ViteDevServer } from "vite";

import type { ConsolePerson, TestConsole } from "./paired-computer";

const dashboardRoot = process.cwd();

export type ScreenServer = {
  open(
    person: ConsolePerson,
    options?: {
      readonly page?: "chat" | "setup";
      readonly width?: number;
      readonly height?: number;
    }
  ): Promise<Page>;
  close(): Promise<void>;
};

/** A missing browser is a failure. These rows are about what a person sees. */
async function browserPath(): Promise<string> {
  const found = await resolveHostedChromiumPath(process.env);
  if (!found) throw new Error("Chrome or Chromium is needed for the Agent Chat screen tests.");
  return found;
}

export async function startScreenServer(console: TestConsole): Promise<ScreenServer> {
  const vite: ViteDevServer = await createServer({
    configFile: false,
    root: dashboardRoot,
    logLevel: "error",
    cacheDir: path.join(console.home, "vite"),
    resolve: { alias: { "@": path.join(dashboardRoot, "src") } },
    css: { postcss: path.join(dashboardRoot, "postcss.config.js") },
    define: { "process.env": "{}" },
    server: {
      host: "127.0.0.1",
      port: 0,
      watch: null,
      proxy: { "/api": { target: console.url } },
    },
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("The screen server has no port.");
  const base = `http://127.0.0.1:${address.port}/e2e-cloud/helpers/agent-chat-screen.html`;
  const browser: Browser = await chromium.launch({
    executablePath: await browserPath(),
    // Its own requests must not show up in a test's record of what git contacted.
    args: ["--no-proxy-server"],
  });

  return {
    async open(person, options = {}) {
      const context = await browser.newContext({
        viewport: { width: options.width ?? 1500, height: options.height ?? 950 },
        extraHTTPHeaders: { authorization: `Bearer ${person.token}` },
      });
      const page = await context.newPage();
      const session = {
        mode: "supabase",
        userId: person.userId,
        email: person.email,
        displayName: person.name,
        role: person.role,
        initials: person.name.slice(0, 2).toUpperCase(),
        orgId: person.orgId,
        orgName: person.orgId,
        planLabel: "Team",
      };
      // Both screens list repositories on load. Finish that request before returning,
      // so a later clone check only sees hosts contacted by the clone.
      const repositoriesListed = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/managed/agent-chat" && url.searchParams.get("listRepos") === "1"
          );
        },
        { timeout: 90_000 }
      );
      await page.goto(
        `${base}?page=${options.page ?? "chat"}&session=${encodeURIComponent(JSON.stringify(session))}`,
        { waitUntil: "load", timeout: 90_000 }
      );
      await repositoriesListed;
      await page
        .getByTestId(options.page === "setup" ? "agent-chat-computers" : "agent-chat-source")
        .waitFor({ timeout: 90_000 });
      // The first load picks a thread itself, so nothing may be clicked before it ends.
      await page
        .locator('[data-testid="agent-chat-loading"], :text("Loading threads")')
        .first()
        .waitFor({ state: "detached", timeout: 90_000 });
      return page;
    },
    async close() {
      await browser.close();
      await vite.close();
    },
  };
}
