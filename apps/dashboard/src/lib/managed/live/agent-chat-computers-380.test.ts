import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, expect as playwrightExpect } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { describe, expect, it, beforeAll, afterAll } from "vitest";

import {
  T07_LONG_COMPUTER_LABEL,
  T07_LONG_PAIRING_COMMAND,
} from "@/test-utils/agent-chat-computers-380-fixture";

const dashboardRoot = process.cwd();
const chromiumInstalled = existsSync(chromium.executablePath());

// The dashboard unit-test job does not install Playwright browsers.
// console-anti-demo.yml installs Chromium and runs this file.
describe.skipIf(!chromiumInstalled)("T07 pairing screen at 380 px", () => {
  let server: ViteDevServer;
  let baseUrl: string;

  beforeAll(async () => {
    server = await createServer({
      configFile: false,
      root: dashboardRoot,
      resolve: {
        alias: {
          "@": path.join(dashboardRoot, "src"),
        },
      },
      css: {
        postcss: path.join(dashboardRoot, "postcss.config.js"),
      },
      esbuild: {
        jsx: "automatic",
      },
      server: {
        host: "127.0.0.1",
        port: 0,
      },
    });
    await server.listen();
    const address = server.httpServer?.address();
    const port =
      address && typeof address === "object" && address !== null
        ? address.port
        : server.config.server.port;
    baseUrl = `http://127.0.0.1:${port}`;
  }, 180_000);

  afterAll(async () => {
    await server?.close();
  });

  it("renders AgentChatComputersPanel without horizontal overflow at 380 px", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 380, height: 800 } });
      await page.route(/\/api\/managed\/runners/, async (route) => {
        if (route.request().method() === "POST") {
          await route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              code: "clpair_test",
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
              command: T07_LONG_PAIRING_COMMAND,
            }),
          });
          return;
        }
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            runners: [
              {
                id: "runner_t07_long_label",
                label: T07_LONG_COMPUTER_LABEL,
                ownerUserId: "user_1",
                createdAt: "2026-12-25T00:00:00.000Z",
                lastSeenAt: "2026-12-25T00:00:00.000Z",
                online: false,
                revokedAt: null,
                mine: true,
                capabilities: {
                  agents: [{ id: "claude", label: "Claude Code", available: true, reason: null }],
                  projects: [],
                  sandbox: "seatbelt",
                  localModel: null,
                  runnerVersion: "1",
                  protocolVersion: 1,
                },
              },
            ],
          }),
        });
      });
      await page.goto(`${baseUrl}/src/test-utils/agent-chat-computers-380.html`, {
        waitUntil: "load",
        timeout: 60_000,
      });
      await page.getByTestId("agent-chat-computers").waitFor({ state: "visible", timeout: 60_000 });
      await page.getByTestId("agent-chat-computer-runner_t07_long_label").waitFor({
        state: "visible",
        timeout: 15_000,
      });
      await playwrightExpect(
        page.getByText(T07_LONG_COMPUTER_LABEL, { exact: true })
      ).toBeVisible();
      await page.getByTestId("agent-chat-connect-computer").click();
      await page.getByTestId("agent-chat-pairing-command").waitFor({ state: "visible" });
      const commandPre = page.getByTestId("agent-chat-pairing-command").locator("pre");
      await playwrightExpect(commandPre).toContainText(T07_LONG_PAIRING_COMMAND);

      const metrics = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="agent-chat-computers"]');
        const doc = document.documentElement;
        const pre = document.querySelector('[data-testid="agent-chat-pairing-command"] pre');
        const preLines =
          pre instanceof HTMLElement
            ? pre.innerText
                .split("\n")
                .map((line) => line.trim())
                .filter(Boolean)
            : [];
        return {
          panelWidth: root instanceof HTMLElement ? root.scrollWidth : doc.scrollWidth,
          docWidth: doc.scrollWidth,
          preLines,
        };
      });
      expect(metrics.panelWidth).toBeLessThanOrEqual(380);
      expect(metrics.docWidth).toBeLessThanOrEqual(380);
      expect(metrics.preLines.some((line) => line.length === 1)).toBe(false);

      const artifactDir = "/opt/cursor/artifacts";
      if (existsSync(artifactDir)) {
        mkdirSync(artifactDir, { recursive: true });
        await page.screenshot({
          path: path.join(artifactDir, "t07-agent-chat-computers-380px.png"),
          fullPage: true,
        });
      }
    } finally {
      await browser.close();
    }
  }, 120_000);
});
