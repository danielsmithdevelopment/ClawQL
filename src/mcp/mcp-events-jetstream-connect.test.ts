import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { connectMcpEventsJetStreamEffect } from "./mcp-events-jetstream.js";

const NATS_SERVER_VERSION = "v2.10.24";

async function natsServerBin(): Promise<string> {
  const configured = process.env.CLAWQL_NATS_SERVER_BIN?.trim();
  if (configured) return configured;
  const cached = `/tmp/nats-server/nats-server-${NATS_SERVER_VERSION}-linux-amd64/nats-server`;
  const { access } = await import("node:fs/promises");
  try {
    await access(cached);
    return cached;
  } catch {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    await run("curl", [
      "-fsSL",
      "-o",
      "/tmp/nats-server.zip",
      `https://github.com/nats-io/nats-server/releases/download/${NATS_SERVER_VERSION}/nats-server-${NATS_SERVER_VERSION}-linux-amd64.zip`,
    ]);
    await run("unzip", ["-o", "/tmp/nats-server.zip", "-d", "/tmp/nats-server"]);
    return cached;
  }
}

const ENV_KEYS = [
  "CLAWQL_NATS_ALLOW_INSECURE",
  "CLAWQL_NATS_USER",
  "CLAWQL_NATS_PASS",
  "CLAWQL_NATS_TOKEN",
  "CLAWQL_NATS_CREDS_FILE",
] as const;

function snapshotEnv(): Record<(typeof ENV_KEYS)[number], string | undefined> {
  const snap = {} as Record<(typeof ENV_KEYS)[number], string | undefined>;
  for (const key of ENV_KEYS) snap[key] = process.env[key];
  return snap;
}

function restoreEnv(snap: Record<(typeof ENV_KEYS)[number], string | undefined>): void {
  for (const key of ENV_KEYS) {
    const value = snap[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function waitForPort(port: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    try {
      const net = await import("node:net");
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port }, () => {
          socket.end();
          resolve();
        });
        socket.on("error", reject);
      });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`NATS did not listen on ${port}`);
}

async function startNats(port: number, store: string, token?: string): Promise<ChildProcess> {
  const args = ["-js", "-p", String(port), "-sd", store];
  if (token) args.push("--auth", token);
  const child = spawn(await natsServerBin(), args, { stdio: "ignore" });
  await waitForPort(port);
  return child;
}

async function stopNats(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 2_000);
  });
}

describe("MCP Events JetStream connect rules", () => {
  const snap = snapshotEnv();
  const children: ChildProcess[] = [];

  afterEach(async () => {
    restoreEnv(snap);
    while (children.length > 0) {
      const child = children.pop();
      if (child) await stopNats(child);
    }
  });

  it("refuses a connection with no credentials", async () => {
    delete process.env.CLAWQL_NATS_ALLOW_INSECURE;
    delete process.env.CLAWQL_NATS_USER;
    delete process.env.CLAWQL_NATS_PASS;
    delete process.env.CLAWQL_NATS_TOKEN;
    delete process.env.CLAWQL_NATS_CREDS_FILE;
    await expect(
      Effect.runPromise(connectMcpEventsJetStreamEffect("tls://nats.example:4222"))
    ).rejects.toThrow(/credentials/i);
  });

  it("passes credentials to a NATS server that requires them", async () => {
    process.env.CLAWQL_NATS_ALLOW_INSECURE = "1";
    process.env.CLAWQL_NATS_TOKEN = "events-token";
    const store = await mkdtemp(join(tmpdir(), "clawql-nats-auth-"));
    const port = 14222;
    children.push(await startNats(port, store, "events-token"));
    const connected = await Effect.runPromise(
      connectMcpEventsJetStreamEffect(`nats://127.0.0.1:${port}`)
    );
    await connected.js.publish("clawql.events.test.default", new TextEncoder().encode("{}"), {
      msgID: "cred-1",
    });
    await connected.close();
  });

  it("publishes the next event after NATS is down for 60 seconds", async () => {
    process.env.CLAWQL_NATS_ALLOW_INSECURE = "1";
    delete process.env.CLAWQL_NATS_TOKEN;
    const store = await mkdtemp(join(tmpdir(), "clawql-nats-reconnect-"));
    const port = 14223;
    let server = await startNats(port, store);
    children.push(server);
    const connected = await Effect.runPromise(
      connectMcpEventsJetStreamEffect(`nats://127.0.0.1:${port}`)
    );
    await connected.js.publish("clawql.events.test.default", new TextEncoder().encode("{}"), {
      msgID: "before-outage",
    });
    await stopNats(server);
    children.pop();
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    server = await startNats(port, store);
    children.push(server);
    const deadline = Date.now() + 20_000;
    let published = false;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        await connected.js.publish("clawql.events.test.default", new TextEncoder().encode("{}"), {
          msgID: "after-outage",
        });
        published = true;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    await connected.close();
    if (!published) {
      throw lastError instanceof Error ? lastError : new Error("publish after reconnect failed");
    }
  }, 120_000);
});
