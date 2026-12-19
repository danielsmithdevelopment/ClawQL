import { createServer } from "node:http";
import { describe, expect, it } from "vitest";

import {
  BROWSER_UNAVAILABLE_MESSAGE,
  HostedBrowserSession,
  resolveHostedChromiumPath,
} from "./hosted-browser.js";

describe("hosted browser session lifecycle", () => {
  it("reports the browser unavailable when Chromium cannot start", async () => {
    const session = new HostedBrowserSession("acs_missing_chrome");
    const status = await session.start({
      ...process.env,
      CLAWQL_AGENT_CHAT_CHROMIUM: "/no/such/clawql-chromium",
    });
    expect(status.available).toBe(false);
    expect(status.running).toBe(false);
    expect(status.reason).toBe(BROWSER_UNAVAILABLE_MESSAGE);
    await session.close();
  });

  it("starts Chromium, serves a frame, and stops", async () => {
    const chromium = await resolveHostedChromiumPath(process.env);
    expect(chromium).toBeTruthy();
    const session = new HostedBrowserSession("acs_browser_life");
    try {
      const started = await session.start(process.env);
      expect(started.available).toBe(true);
      expect(started.running).toBe(true);
      const frame = await session.frame();
      expect(frame.bytes.length).toBeGreaterThan(20);
      expect(frame.mimeType).toBe("image/jpeg");
    } finally {
      await session.close();
    }
    expect(session.running).toBe(false);
  });

  it("captures element HTML, computed CSS, and a cropped PNG", async () => {
    const chromium = await resolveHostedChromiumPath(process.env);
    expect(chromium).toBeTruthy();
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body style="margin:0">
          <button id="save" style="position:absolute;left:20px;top:30px;width:120px;height:40px">Save</button>
        </body></html>`
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const session = new HostedBrowserSession("acs_browser_capture");
    try {
      const started = await session.start(process.env);
      expect(started.running).toBe(true);
      await session.navigate(`http://127.0.0.1:${address.port}/`);
      const capture = await session.captureAt({
        x: 40,
        y: 50,
        frameWidth: 1280,
        frameHeight: 800,
      });
      expect(capture.html).toMatch(/<button[^>]*id="save"/i);
      expect(capture.html).toMatch(/Save/);
      expect(capture.css.length).toBeGreaterThan(10);
      expect(capture.pngBase64.length).toBeGreaterThan(20);
      expect(capture.selector).toContain("button");
    } finally {
      await session.close();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });
});
