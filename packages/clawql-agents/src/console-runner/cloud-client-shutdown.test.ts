/**
 * What a thread is told when its runner stops while the agent is still working.
 * The agent is a real child process and the cloud is a loopback server.
 */
import { createServer } from "node:http";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runCloudClient } from "./cloud-client.js";
import {
  CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
  type ConsoleToRunnerEvent,
  type SessionEnvelope,
} from "./session-protocol.js";

const THREAD = "acs_shutdown";
const RESTARTED = "The runner restarted. This session did not continue.";

/** Answers the ACP handshake, says "halfway", then does what `ending` says. */
const agentSource = (ending: string) => `#!${process.execPath}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let at;
  while ((at = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, at).trim();
    buf = buf.slice(at + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, authMethods: [] } });
    else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "acp_1" } });
    else if (msg.method === "session/prompt") {
      send({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "halfway" } } } });
      ${ending}
    }
  }
});
`;

const ASK = `send({ id: 9000, method: "session/request_permission", params: { prompt: "Save notes.txt", toolCall: { title: "Save notes.txt", rawInput: { path: "notes.txt" } } } });`;
const CRASH = `setTimeout(() => process.exit(3), 50);`;

async function waitFor(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("a runner that stops during a turn", () => {
  let home: string;
  let closeCloud: () => Promise<void>;
  let url: string;
  let events: SessionEnvelope[];
  let commands: { seq: number; commandId: string; envelope: SessionEnvelope }[];
  /** Status for every request. 401 is what a runner sees when it is disconnected. */
  let status: number;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "clawql-runner-shutdown-"));
    events = [];
    commands = [];
    status = 200;
    let acked = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const answer = (body: unknown) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (status !== 200) return answer({ error: "Sign in to the company network" });
        const at = new URL(req.url ?? "/", "http://127.0.0.1");
        if (at.pathname.endsWith("/events")) {
          const { envelopes } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            envelopes: SessionEnvelope[];
          };
          // Like the console, drop repeats: a stop can cut off the answer to a delivered event.
          const fresh = envelopes.filter((row) => row.seq > (events.at(-1)?.seq ?? 0));
          events.push(...fresh);
          return answer({ applied: fresh.length });
        }
        if (at.pathname.endsWith("/commands")) {
          acked = Math.max(acked, Number(at.searchParams.get("ack") ?? "0"));
          return answer({ commands: commands.filter((row) => row.seq > acked) });
        }
        return answer({ ok: true });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeCloud = () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
  });

  afterEach(async () => {
    await closeCloud();
    await rm(home, { recursive: true, force: true });
  });

  const send = (event: ConsoleToRunnerEvent) => {
    const seq = commands.length + 1;
    commands.push({
      seq,
      commandId: `cmd_${seq}`,
      envelope: {
        protocolVersion: CONSOLE_RUNNER_SESSION_PROTOCOL_VERSION,
        direction: "console_to_runner",
        sessionId: THREAD,
        seq,
        at: new Date().toISOString(),
        event,
      },
    });
  };

  const startRunner = (agent: string) => {
    const abort = new AbortController();
    const done = runCloudClient({
      credentials: { runnerId: "rnr_1", token: "t", url, label: "box" },
      env: { CLAWQL_HOME: home, HOME: home, PATH: process.env.PATH ?? "" },
      runnerVersion: "8.0.0",
      signal: abort.signal,
      log: () => undefined,
      resolveLaunch: () => ({ command: agent, args: [], env: {} }),
    }).catch(() => undefined);
    return {
      done,
      stop: async () => {
        abort.abort();
        await done;
      },
    };
  };

  const startTurn = async (ending: string) => {
    const agent = join(home, "agent");
    await writeFile(agent, agentSource(ending));
    await chmod(agent, 0o755);
    send({
      type: "session.start",
      orgId: "org_1",
      workspaceRoot: "",
      codingAgent: "opencode",
      modelId: null,
    });
    send({ type: "session.prompt", text: "write the notes", queued: false });
    return { agent, runner: startRunner(agent) };
  };

  const errors = () =>
    events.flatMap((row) => (row.event.type === "session.error" ? [row.event.message] : []));
  const saw = (type: SessionEnvelope["event"]["type"]) =>
    events.some((row) => row.event.type === type);

  const stops = {
    "is told to stop": async (runner: ReturnType<typeof startRunner>) => runner.stop(),
    "gets a 401 from a proxy": async (runner: ReturnType<typeof startRunner>) => {
      status = 401;
      await runner.done;
      status = 200;
    },
  };

  for (const [name, stop] of Object.entries(stops)) {
    it(`only says that the runner restarted, when it ${name}`, async () => {
      const { agent, runner } = await startTurn(ASK);
      await waitFor("the agent to ask", () => saw("permission.request"));
      const before = events.length;
      await stop(runner);

      const next = startRunner(agent);
      await waitFor("the restart notice", () => errors().includes(RESTARTED));
      await next.stop();

      expect(errors()).toEqual([RESTARTED]);
      const after = events.slice(before).map((row) => row.event);
      // An idle status would say that the turn finished, and would send a queued message.
      expect(after.filter((row) => row.type === "session.status" && row.status === "idle")).toEqual(
        []
      );
      // What the agent had already said is kept.
      expect(after).toContainEqual(
        expect.objectContaining({ type: "message.append", role: "agent", text: "halfway" })
      );
      expect(events.map((row) => row.seq)).toEqual(events.map((_, index) => index + 1));
    });
  }

  it("reports the agent's own error when the agent crashes and the runner keeps running", async () => {
    const { runner } = await startTurn(CRASH);
    await waitFor("the crash", () => errors().length > 0);
    expect(errors()).toEqual(["The coding agent stopped before it answered (exit code 3)."]);
    await waitFor("the turn to end", () =>
      events.some((row) => row.event.type === "session.status" && row.event.status === "idle")
    );
    await runner.stop();
  });

  it("keeps the agent's own error when the runner stops after the crash", async () => {
    const { agent, runner } = await startTurn(CRASH);
    await waitFor("the crash", () => errors().length > 0);
    await runner.stop();
    const next = startRunner(agent);
    await waitFor("the restart notice", () => errors().includes(RESTARTED));
    await next.stop();
    expect(errors()).toEqual([
      "The coding agent stopped before it answered (exit code 3).",
      RESTARTED,
    ]);
  });
});
