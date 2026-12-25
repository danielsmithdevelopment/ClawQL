import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

describe("T07 pairing screen at 380 px", () => {
  it("renders the computers panel without horizontal overflow at 380 px", async () => {
    const fixture = join(here, "fixtures/agent-chat-computers-panel.html");
    const html = await readFile(fixture, "utf8");
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 380, height: 800 } });
      await page.setContent(html, { waitUntil: "load" });
      await page.getByTestId("agent-chat-connect-computer").click();
      await page.getByTestId("agent-chat-pairing-command").waitFor({ state: "visible" });
      const metrics = await page.evaluate(() => {
        const root = document.querySelector('[data-testid="agent-chat-computers"]');
        const doc = document.documentElement;
        return {
          panelWidth: root instanceof HTMLElement ? root.scrollWidth : doc.scrollWidth,
          docWidth: doc.scrollWidth,
        };
      });
      expect(metrics.panelWidth).toBeLessThanOrEqual(380);
      expect(metrics.docWidth).toBeLessThanOrEqual(380);
      await page.screenshot({
        path: "/opt/cursor/artifacts/t07-agent-chat-computers-380px.png",
        fullPage: true,
      });
    } finally {
      await browser.close();
    }
  });
});