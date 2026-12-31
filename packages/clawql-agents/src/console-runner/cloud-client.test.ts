import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { RUNNER_DISCONNECTED, runCloudClient } from "./cloud-client.js";
import { writeRunnerCredentials, writeRunningSessions } from "./runner-files.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type ConsoleToRunnerEnvelope,
  type SessionEnvelope,
} from "./session-protocol.js";

type FakeCloud = {
  readonly url: string;
  readonly events: SessionEnvelope[];
  readonly commands: { seq: number; commandId: string; envelope: SessionEnvelope }[];
  close(): Promise<void>;
  setStatus(status: number): void;
  setEventsStatus(status: number): void;
};

async function fakeCloud(): Promise<FakeCloud> {
  const events: SessionEnvelope[] = [];
  const commands: FakeCloud["commands"] = [];
  let status = 200;
  let eventsStatus = 200;
  let acked = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (status === 401) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Pairing failed" }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/runner/v1/hello") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/runner/v1/commands") {
      const ack = Number(url.searchParams.get("ack") ?? "0");
      acked = Math.max(acked, ack);
      const pending = commands.filter((command) => command.seq > acked);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ commands: pending }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/runner/v1/events") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          envelopes: SessionEnvelope[];
        };
        if (eventsStatus !== 200) {
          const refused = body.envelopes.every(
            (row) => row.event.type === "session.error" && row.event.code === "events_refused"
          );
          if (!refused) {
            res.writeHead(eventsStatus, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "refused" }));
            return;
          }
        }
        events.push(...body.envelopes);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ applied: body.envelopes.length }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    events,
    commands,
    setStatus(next) {
      status = next;
    },
    setEventsStatus(next) {
      eventsStatus = next;
    },
    close: () =>
      new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function startEnvelope(sessionId: string): ConsoleToRunnerEnvelope {
  return {
    protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
    direction: "console_to_runner",
    sessionId,
    seq: 1,
    at: new Date().toISOString(),
    event: {
      type: "session.start",
      orgId: "org_live",
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    },
  };
}

describe("runner cloud client", () => {
  it("runs a full loop against a fake cloud and does not repeat a command", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-cloud-"));
    const cloud = await fakeCloud();
    const env = { CLAWQL_HOME: root, PATH: process.env.PATH ?? "" };
    writeRunnerCredentials(
      {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_secret_token",
        url: cloud.url,
        label: "box",
      },
      env
    );
    cloud.commands.push({ seq: 1, commandId: "cmd_1", envelope: startEnvelope("acs_loop") });
    const abort = new AbortController();
    const logs: string[] = [];
    const run = runCloudClient({
      credentials: {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_secret_token",
        url: cloud.url,
        label: "box",
      },
      env,
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
      log: (line) => logs.push(line),
    });
    const started = Date.now();
    while (
      !cloud.events.some((row) => row.event.type === "session.started") &&
      Date.now() - started < 4000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    cloud.commands.push({ seq: 1, commandId: "cmd_1", envelope: startEnvelope("acs_loop") });
    await new Promise((resolve) => setTimeout(resolve, 200));
    abort.abort();
    await run.catch(() => undefined);
    await cloud.close();
    expect(cloud.events.filter((row) => row.event.type === "session.started")).toHaveLength(1);
    expect(logs.join("\n")).not.toContain("clrnr_secret_token");
    const mode = (await stat(join(root, "runner", "credentials.json"))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("stops on 401 and prints the pair-again message", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-cloud-401-"));
    const cloud = await fakeCloud();
    cloud.setStatus(401);
    const logs: string[] = [];
    await expect(
      runCloudClient({
        credentials: {
          runnerId: "rnr_0123456789abcdef",
          token: "clrnr_secret_token",
          url: cloud.url,
          label: "box",
        },
        env: { CLAWQL_HOME: root },
        runnerVersion: "8.0.0",
        allowLoopbackHttp: true,
        log: (line) => logs.push(line),
      })
    ).rejects.toThrow(RUNNER_DISCONNECTED);
    await cloud.close();
    expect(logs).toContain(RUNNER_DISCONNECTED);
    expect(logs.join("\n")).not.toContain("clrnr_secret_token");
  });

  it("removes saved checkpoints when Ontologiql refuses the token, not when a proxy answers 401", async () => {
    for (const [body, kept] of [
      ["<html>Sign in to the company network</html>", true],
      [JSON.stringify({ error: "Pairing failed" }), false],
    ] as const) {
      const home = await mkdtemp(join(tmpdir(), "clawql-runner-401-"));
      const store = join(home, "runner", "checkpoint-stores", "acs_1.git");
      const registry = join(home, "runner", "checkpoints", "acs_1.json");
      await mkdir(store, { recursive: true });
      await mkdir(join(registry, ".."), { recursive: true });
      await writeFile(registry, "{}");
      await expect(
        runCloudClient({
          credentials: { runnerId: "rnr_1", token: "t", url: "http://127.0.0.1:9", label: "box" },
          env: { CLAWQL_HOME: home, PATH: process.env.PATH ?? "" },
          runnerVersion: "8.0.0",
          log: () => undefined,
          fetchImpl: async () => new Response(body, { status: 401 }),
        })
      ).rejects.toThrow(RUNNER_DISCONNECTED);
      expect([existsSync(store), existsSync(registry)]).toEqual([kept, kept]);
    }
  });

  it("keeps unsent events when the network drops mid-turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-cloud-drop-"));
    const cloud = await fakeCloud();
    const env = { CLAWQL_HOME: root };
    cloud.commands.push({ seq: 1, commandId: "cmd_drop", envelope: startEnvelope("acs_drop") });
    const abort = new AbortController();
    const run = runCloudClient({
      credentials: {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_secret_token",
        url: cloud.url,
        label: "box",
      },
      env,
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
      fetchImpl: (() => {
        let dropped = false;
        return async (input, init) => {
          const url = String(input);
          if (!dropped && url.includes("/events")) {
            dropped = true;
            throw new Error("network cut");
          }
          return fetch(input, init);
        };
      })(),
    });
    const started = Date.now();
    while (cloud.events.length === 0 && Date.now() - started < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    abort.abort();
    await run.catch(() => undefined);
    await cloud.close();
    const startedEvents = cloud.events.filter((row) => row.event.type === "session.started");
    expect(startedEvents).toHaveLength(1);
  });

  it("reports runner_restarted instead of continuing a session", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-cloud-restart-"));
    const cloud = await fakeCloud();
    const env = { CLAWQL_HOME: root };
    writeRunningSessions({ acs_old: { seq: 4 } }, env);
    const abort = new AbortController();
    const run = runCloudClient({
      credentials: {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_secret_token",
        url: cloud.url,
        label: "box",
      },
      env,
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
    });
    const started = Date.now();
    while (
      !cloud.events.some(
        (row) => row.event.type === "session.error" && row.event.code === "runner_restarted"
      ) &&
      Date.now() - started < 4000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    abort.abort();
    await run.catch(() => undefined);
    await cloud.close();
    const restarted = cloud.events.find(
      (row) => row.event.type === "session.error" && row.event.code === "runner_restarted"
    );
    expect(restarted?.seq).toBe(5);
  });

  it("tells the cloud when a thread's events are set aside", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-cloud-aside-"));
    const cloud = await fakeCloud();
    const env = { CLAWQL_HOME: root, PATH: process.env.PATH ?? "" };
    cloud.setEventsStatus(400);
    cloud.commands.push({ seq: 1, commandId: "cmd_aside", envelope: startEnvelope("acs_aside") });
    const abort = new AbortController();
    const run = runCloudClient({
      credentials: {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_secret_token",
        url: cloud.url,
        label: "box",
      },
      env,
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
    });
    const started = Date.now();
    while (
      !cloud.events.some(
        (row) => row.event.type === "session.error" && row.event.code === "events_refused"
      ) &&
      Date.now() - started < 4000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    abort.abort();
    await run.catch(() => undefined);
    await cloud.close();
    const refused = cloud.events.find(
      (row) => row.event.type === "session.error" && row.event.code === "events_refused"
    );
    expect(refused?.sessionId).toBe("acs_aside");
    expect(refused?.seq).toBeGreaterThan(0);
  });

  it("starts a later session.start after the remembered last seq", async () => {
    const root = await mkdtemp(join(tmpdir(), "clawql-cloud-seq-"));
    const cloud = await fakeCloud();
    const env = { CLAWQL_HOME: root, PATH: process.env.PATH ?? "" };
    cloud.commands.push({ seq: 1, commandId: "cmd_seq_1", envelope: startEnvelope("acs_seq") });
    const abort = new AbortController();
    const run = runCloudClient({
      credentials: {
        runnerId: "rnr_0123456789abcdef",
        token: "clrnr_secret_token",
        url: cloud.url,
        label: "box",
      },
      env,
      runnerVersion: "8.0.0",
      allowLoopbackHttp: true,
      signal: abort.signal,
    });
    const started = Date.now();
    while (
      cloud.events.filter((row) => row.event.type === "session.started").length < 1 &&
      Date.now() - started < 4000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const firstLast = Math.max(...cloud.events.map((row) => row.seq), 0);
    cloud.commands.push({
      seq: 2,
      commandId: "cmd_seq_2",
      envelope: {
        ...startEnvelope("acs_seq"),
        event: {
          type: "session.start",
          orgId: "org_live",
          workspaceRoot: "",
          codingAgent: "opencode",
          modelId: null,
          lastSeq: 0,
        },
      },
    });
    const again = Date.now();
    while (
      cloud.events.filter((row) => row.event.type === "session.started").length < 2 &&
      Date.now() - again < 4000
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    abort.abort();
    await run.catch(() => undefined);
    await cloud.close();
    const starts = cloud.events.filter((row) => row.event.type === "session.started");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.seq).toBeGreaterThan(firstLast);
  });
});
