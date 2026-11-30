/**
 * C15 session driver — intended to run inside `unshare --user --map-root-user --net`
 * so the only working network path is loopback (the recording sink / MCP server).
 *
 * Spawns dist/server-http.js under the default profile (not regulated), runs an MCP
 * session, and writes a JSON report to CLAWQL_C15_REPORT_PATH.
 *
 * Env:
 *   CLAWQL_C15_REPORT_PATH   — required, output JSON
 *   CLAWQL_C15_RECORD_PATH   — outbound recorder JSONL (passed to the server)
 *   CLAWQL_C15_INJECT_OUTBOUND — optional URL for fault injection
 *   CLAWQL_C15_ALLOW_HOSTS   — comma-separated allowlist (default: 127.0.0.1,localhost,::1)
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createServer } from "node:http";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_HTTP_JS = join(ROOT, "dist", "server-http.js");
const RECORDER = join(ROOT, "scripts", "security", "c15-outbound-recorder.mjs");
const LO_UP = join(ROOT, "scripts", "security", "c15-lo-up.py");

/** Inside unshare --net, loopback is down until flagged IFF_UP (no iproute2 required). */
function ensureLoopbackUp() {
  const r = spawnSync("python3", [LO_UP], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`failed to bring up lo: ${r.stderr || r.stdout || r.status}`);
  }
}

const reportPath = process.env.CLAWQL_C15_REPORT_PATH?.trim();
if (!reportPath) {
  console.error("CLAWQL_C15_REPORT_PATH is required");
  process.exit(2);
}

const allowHosts = new Set(
  (process.env.CLAWQL_C15_ALLOW_HOSTS || "127.0.0.1,localhost,::1")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

async function pickFreePort() {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/** Recording sink: the only operator-configured HTTP destination on loopback. */
async function startRecordingSink() {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sink: true }));
    });
  });
  const port = await new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
    server.on("error", reject);
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

async function parsePossiblySse(res) {
  const ct = res.headers.get("content-type") || "";
  const text = await res.text();
  if (ct.includes("text/event-stream") || text.startsWith("event:")) {
    const lines = text.split("\n").filter((l) => l.startsWith("data:"));
    const last = lines[lines.length - 1];
    if (!last) return { raw: text };
    return JSON.parse(last.slice(5).trim());
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

function readRecordEvents(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { kind: "parse_error", host: l };
      }
    });
}

function unexpectedFromEvents(events, allow) {
  const unexpected = [];
  for (const ev of events) {
    if (ev.kind === "recorder_ready" || ev.kind === "fault_inject") continue;
    const host = String(ev.host || "")
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
    if (!host) continue;
    // Ignore recorder meta that stores a full URL in host for fault_inject path.
    let hostname = host;
    try {
      if (host.includes("://")) hostname = new URL(host).hostname.toLowerCase();
    } catch {
      /* keep hostname */
    }
    if (allow.has(hostname)) continue;
    unexpected.push(ev);
  }
  return unexpected;
}

async function main() {
  if (!existsSync(SERVER_HTTP_JS)) {
    throw new Error(`missing ${SERVER_HTTP_JS} — run npm run build`);
  }

  ensureLoopbackUp();

  const home = await mkdtemp(join(tmpdir(), "clawql-c15-"));
  const recordPath =
    process.env.CLAWQL_C15_RECORD_PATH?.trim() || join(home, "outbound.jsonl");
  await mkdir(dirname(recordPath), { recursive: true });
  await writeFile(recordPath, "", "utf8");

  const sink = await startRecordingSink();
  // Operator-configured destination: the recording sink itself.
  allowHosts.add("127.0.0.1");
  allowHosts.add("localhost");

  const port = await pickFreePort();
  const apiKey = `c15-minted-${Date.now()}`;
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${RECORDER}`]
    .filter(Boolean)
    .join(" ")
    .trim();

  const instanceSpec = {
    tier: "standard",
    memory: { enabled: false },
    documents: { enabled: false },
    sandbox: { enabled: false },
    data: { enabled: false },
    automation: {
      schedule: { enabled: false },
      notify: { enabled: false },
      workflow: { enabled: false },
      argocd: { enabled: false },
    },
  };

  const childEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LANG: process.env.LANG,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: "test",
    NODE_OPTIONS: nodeOptions,
    CLAWQL_HOME: home,
    // Default profile — deliberately not regulated.
    CLAWQL_TIER: "standard",
    CLAWQL_INSTANCE_SPEC: JSON.stringify(instanceSpec),
    CLAWQL_AUTH_MODE: "apiKey",
    CLAWQL_API_KEY: apiKey,
    CLAWQL_WORM_ENABLED: "1",
    CLAWQL_WORM_LOCAL: "sqlite",
    // In-process dual-ack peer (no network). Not "none" — that is an unknown mode.
    CLAWQL_WORM_REMOTE: "memory",
    CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE: "1",
    CLAWQL_HTTP_SKIP_PAYMENTS: "1",
    CLAWQL_HTTP_SKIP_GRAPHQL: "1",
    CLAWQL_SECRET_STORE: "memory",
    CLAWQL_PENDING_STORE: "sqlite",
    CLAWQL_ENABLE_OTEL_TRACING: "0",
    PORT: String(port),
    MCP_PORT: String(port),
    MCP_HOST: "127.0.0.1",
    CLAWQL_C15_RECORD_PATH: recordPath,
    CLAWQL_C15_INJECT_OUTBOUND: process.env.CLAWQL_C15_INJECT_OUTBOUND || "",
    // Sink URL available if a future tool path needs a configured destination.
    CLAWQL_C15_SINK_URL: sink.baseUrl,
  };
  // Strip parent OTEL / telemetry endpoints so a polluted runner env cannot
  // look like operator-configured product telemetry.
  for (const k of [
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "CLAWQL_ENABLE_LANGFUSE_EVAL",
  ]) {
    delete childEnv[k];
  }

  const child = spawn(process.execPath, [SERVER_HTTP_JS], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });
  child.stdout.on("data", (d) => {
    stdout += d.toString("utf8");
  });

  const exitCode = new Promise((resolve) => child.on("exit", (c) => resolve(c)));

  const killChild = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([exitCode, new Promise((r) => setTimeout(r, 3000))]);
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await exitCode;
    }
  };

  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`server exited before listen code=${child.exitCode}\n${stderr}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
          signal: AbortSignal.timeout(500),
        });
        if (res.ok || res.status === 401 || res.status === 403) break;
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    // Confirm healthz actually succeeded (do not proceed on timeout alone).
    {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(2000),
      }).catch((e) => {
        throw new Error(`server never listened on ${port}: ${e}\nstderr:\n${stderr}`);
      });
      if (!(health.ok || health.status === 401 || health.status === 403)) {
        throw new Error(`healthz unexpected status ${health.status}\nstderr:\n${stderr}`);
      }
    }

    const base = `http://127.0.0.1:${port}`;
    const initRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "c15-no-telemetry", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id") || "";
    const initBody = await parsePossiblySse(initRes);
    if (!initRes.ok) {
      throw new Error(`initialize failed ${initRes.status}: ${JSON.stringify(initBody)}`);
    }

    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${apiKey}`,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });

    const toolsRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${apiKey}`,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const toolsBody = await parsePossiblySse(toolsRes);

    // Positive control against the recording sink (operator-configured route).
    const sinkHit = await fetch(`${sink.baseUrl}/c15-positive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ping: true }),
    });
    if (!sinkHit.ok) {
      throw new Error(`recording sink positive control failed: ${sinkHit.status}`);
    }

    // Give fault-inject timer a chance to fire when enabled.
    if (process.env.CLAWQL_C15_INJECT_OUTBOUND?.trim()) {
      await new Promise((r) => setTimeout(r, 1200));
    }

    const events = readRecordEvents(recordPath);
    const unexpected = unexpectedFromEvents(events, allowHosts);
    const injectEnabled = Boolean(process.env.CLAWQL_C15_INJECT_OUTBOUND?.trim());

    const report = {
      ok: unexpected.length === 0,
      injectEnabled,
      sinkRequests: sink.requests.length,
      sinkUrl: sink.baseUrl,
      toolsListStatus: toolsRes.status,
      toolsListOk: toolsRes.ok,
      eventCount: events.length,
      unexpected,
      events,
      stderrTail: stderr.slice(-2000),
      stdoutTail: stdout.slice(-1000),
    };

    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    // Always exit 0 when the report is written; the e2e suite interprets `ok`.
    process.exitCode = 0;
  } finally {
    await killChild();
    await sink.close();
  }
}

main().catch(async (err) => {
  const payload = {
    ok: false,
    error: err instanceof Error ? err.message : String(err),
  };
  try {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch {
    /* ignore */
  }
  console.error(err);
  process.exit(1);
});
