import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintAgentChatRunnerTokenEffect } from "clawql-auth";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { createConsoleRunnerServer } from "./http-server.js";
import { ConsoleRunnerPtyRegistry, createPtyUtf8ChunkDecoder } from "./pty.js";

const RUNNER_SECRET = "runner-pty-secret";
const SIGNING_ENV = {
  CLAWQL_MCP_OAUTH_SIGNING_SECRET: "test-mcp-oauth-signing-secret-32b!!",
} as NodeJS.ProcessEnv;

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("timed out waiting for PTY output");
}

async function postPty(
  baseUrl: string,
  sessionId: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const minted = await Effect.runPromise(
    mintAgentChatRunnerTokenEffect({
      orgId: "org_live",
      sessionId,
      env: SIGNING_ENV,
    })
  );
  const res = await fetch(`${baseUrl}/v1/pty`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${RUNNER_SECRET}`,
      "x-clawql-runner-credential": minted.accessToken,
    },
    body: JSON.stringify({ sessionId, ...body }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  expect(res.ok, JSON.stringify(json)).toBe(true);
  return json;
}

describe("console runner PTY", () => {
  it("starts a PTY, writes a command, and reads the output", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "clawql-pty-"));
    const registry = new ConsoleRunnerPtyRegistry();
    try {
      const created = registry.create({
        sessionId: "acs_pty_direct",
        workspaceRoot: cwd,
        cols: 80,
        rows: 24,
      });
      expect(created.alive).toBe(true);
      expect(created.cwd).toBe(cwd);
      registry.input("acs_pty_direct", "printf 'pty-direct-ok\\n'\n");
      await waitFor(
        () => registry.snapshot("acs_pty_direct")?.scrollback.includes("pty-direct-ok") === true
      );
      const resized = registry.resize("acs_pty_direct", 100, 30);
      expect(resized.cols).toBe(100);
      expect(resized.rows).toBe(30);
      const attached = registry.attach("acs_pty_direct");
      expect(attached.scrollback).toContain("pty-direct-ok");
      expect(registry.scrollback("acs_pty_direct").scrollback).toContain("pty-direct-ok");
    } finally {
      registry.close("acs_pty_direct");
    }
  });

  it("exposes create, attach, input, resize, and scrollback over HTTP", async () => {
    const home = await mkdtemp(join(tmpdir(), "clawql-pty-http-"));
    const cwd = join(home, "orgs", "org_live", "Dashboard", "agent-workspaces", "acs_pty_http");
    await mkdir(cwd, { recursive: true });
    const { server } = createConsoleRunnerServer({
      hostLabel: "runner-pty-test",
      authToken: RUNNER_SECRET,
      env: { ...SIGNING_ENV, CLAWQL_HOME: home, CLAWQL_MANAGED_MULTI_TENANT: "1" },
      resolveLaunch: () => null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const sessionId = "acs_pty_http";
    try {
      const created = await postPty(baseUrl, sessionId, {
        action: "create",
        workspaceRoot: "/tmp/caller-supplied-pty-cwd",
        cols: 80,
        rows: 24,
      });
      expect(created.alive).toBe(true);
      expect(created.cwd).toBe(cwd);

      await postPty(baseUrl, sessionId, {
        action: "input",
        data: "printf 'pty-http-ok\\n'\n",
      });

      let scrollback = "";
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !scrollback.includes("pty-http-ok")) {
        const read = await postPty(baseUrl, sessionId, { action: "read", afterSeq: 0 });
        scrollback = String(read.scrollback ?? "");
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(scrollback).toContain("pty-http-ok");

      const resized = await postPty(baseUrl, sessionId, {
        action: "resize",
        cols: 90,
        rows: 28,
      });
      expect(resized.cols).toBe(90);
      expect(resized.rows).toBe(28);

      const attached = await postPty(baseUrl, sessionId, { action: "attach" });
      expect(String(attached.scrollback ?? "")).toContain("pty-http-ok");
      const history = await postPty(baseUrl, sessionId, { action: "scrollback" });
      expect(String(history.scrollback ?? "")).toContain("pty-http-ok");

      const bare = await fetch(`${baseUrl}/v1/pty`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "status", sessionId }),
      });
      expect(bare.status).toBe(401);
    } finally {
      await postPty(baseUrl, sessionId, { action: "close" }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      );
    }
  });

  it("decodes multi-byte UTF-8 sequences split across separate Buffer chunks without U+FFFD", async () => {
    // 1. Direct StringDecoder chunk boundary check across Japanese + accented UTF-8.
    const expected = "日本語 café résumé 🚀";
    const full = Buffer.from(expected, "utf8");
    const decoder = createPtyUtf8ChunkDecoder();
    // Split directly inside the 3-byte Japanese char (byte 2) and inside the 2-byte é (near end).
    const part1 = full.subarray(0, 2);
    const part2 = full.subarray(2, 13);
    const part3 = full.subarray(13);
    const decoded =
      decoder.write(part1) + decoder.write(part2) + decoder.write(part3) + decoder.end();
    expect(decoded).toBe(expected);
    expect(decoded).not.toContain("\ufffd");

    // 2. End-to-end real PTY emitting a Japanese + accented string split mid-character across writes.
    const cwd = await mkdtemp(join(tmpdir(), "clawql-pty-utf8-"));
    const registry = new ConsoleRunnerPtyRegistry();
    const received: string[] = [];
    try {
      registry.create({
        sessionId: "acs_pty_utf8",
        workspaceRoot: cwd,
        cols: 80,
        rows: 24,
        onData: (chunk) => received.push(chunk),
      });
      // Write raw UTF-8 bytes of "日本語 café\n" split across two os.write calls with a pause between.
      registry.input(
        "acs_pty_utf8",
        `python3 -c 'import os,time; b="UTF8OK:日本語 café\\n".encode("utf-8"); os.write(1,b[:9]); time.sleep(0.05); os.write(1,b[9:])'\n`
      );
      await waitFor(() => received.join("").includes("UTF8OK:日本語 café"));
      const joined = received.join("");
      expect(joined).toContain("UTF8OK:日本語 café");
      expect(joined).not.toContain("\ufffd");
    } finally {
      registry.close("acs_pty_utf8");
    }
  });
});
