import { createServer } from "node:http";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintAgentChatRunnerTokenEffect } from "clawql-auth";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  CHROMIUM_UNAVAILABLE_SKIP,
  confineHostedBrowserUrl,
  resolveHostedChromiumPath,
} from "./hosted-browser.js";
import { createConsoleRunnerServer } from "./http-server.js";

const chromiumBinary = await resolveHostedChromiumPath(process.env);

const RUNNER_SECRET = "runner-browser-secret";
const SIGNING_ENV = {
  CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
} as NodeJS.ProcessEnv;

describe("hosted browser navigation confinement", () => {
  it("accepts a loopback http URL and refuses every other address", () => {
    expect(confineHostedBrowserUrl("http://127.0.0.1:4173/app").href).toBe(
      "http://127.0.0.1:4173/app"
    );
    expect(confineHostedBrowserUrl("http://localhost:4173/").hostname).toBe("127.0.0.1");
    for (const raw of [
      "http://169.254.169.254/latest/meta-data/",
      "http://example.com/",
      "https://metadata.google.internal/",
      "file:///etc/passwd",
      "http://user:pass@127.0.0.1:4173/",
      "http://127.0.0.1.example.com/",
      "http://localtest.me:4173/",
    ]) {
      expect(() => confineHostedBrowserUrl(raw)).toThrow(/discovered server/);
    }
  });

  it("opens a discovered loopback URL and refuses an undiscovered or external URL", async (ctx) => {
    if (!chromiumBinary) {
      ctx.skip(CHROMIUM_UNAVAILABLE_SKIP);
    }
    const home = await mkdtemp(join(tmpdir(), "clawql-browser-nav-"));
    const workspace = join(
      home,
      "orgs",
      "org_live",
      "Dashboard",
      "agent-workspaces",
      "acs_browser_nav"
    );
    await mkdir(workspace, { recursive: true });
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>preview</title><p>ok</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const previous = process.cwd();
    const { server: runner } = createConsoleRunnerServer({
      hostLabel: "runner-browser-nav",
      authToken: RUNNER_SECRET,
      env: { ...process.env, ...SIGNING_ENV, CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      resolveLaunch: () => null,
    });
    await new Promise<void>((resolve) => runner.listen(0, "127.0.0.1", resolve));
    const runnerAddress = runner.address();
    if (!runnerAddress || typeof runnerAddress === "string") throw new Error("no runner port");
    const baseUrl = `http://127.0.0.1:${runnerAddress.port}`;
    const sessionId = "acs_browser_nav";
    const minted = await Effect.runPromise(
      mintAgentChatRunnerTokenEffect({
        orgId: "org_live",
        sessionId,
        env: SIGNING_ENV,
      })
    );
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/v1/browser`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${RUNNER_SECRET}`,
          "x-clawql-runner-credential": minted.accessToken,
        },
        body: JSON.stringify({
          sessionId,
          workspaceRoot: "agent-workspaces/acs_browser_nav",
          ...body,
        }),
      });
      const payload = (await res.json()) as Record<string, unknown>;
      return { status: res.status, body: payload };
    };
    try {
      process.chdir(workspace);
      const opened = await post({
        action: "navigate",
        url: `http://127.0.0.1:${address.port}/preview`,
      });
      expect(opened.status).toBe(200);

      const metadata = await post({
        action: "navigate",
        url: "http://169.254.169.254/latest/meta-data/",
      });
      expect(metadata.status).toBe(400);
      expect(String(metadata.body.message ?? "")).toMatch(/discovered server/);

      const fileUrl = await post({ action: "navigate", url: "file:///etc/passwd" });
      expect(fileUrl.status).toBe(400);

      const undiscovered = await post({ action: "navigate", url: "http://127.0.0.1:9/" });
      expect(undiscovered.status).toBe(400);
      expect(undiscovered.body.error).toBe("port_not_discovered");
      await post({ action: "close" });
    } finally {
      process.chdir(previous);
      server.closeAllConnections?.();
      runner.closeAllConnections?.();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
      await new Promise<void>((resolve, reject) =>
        runner.close((err) => (err ? reject(err) : resolve()))
      );
    }
  }, 45_000);
});
