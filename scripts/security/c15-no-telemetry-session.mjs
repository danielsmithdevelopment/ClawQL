/**
 * C15 session driver — run inside `c15-netns-enter.sh` so leaving packets hit
 * the TUN + tcpdump capture (Z1). Optional Node attribution recorder is not the gate.
 *
 * Env:
 *   CLAWQL_C15_REPORT_PATH   — required JSON report
 *   CLAWQL_C15_PCAP_PATH     — set by netns enter
 *   CLAWQL_C15_FAULT_INJECT  — server-side vectors (forwarded to server)
 *   CLAWQL_C15_IDLE_MS       — idle after tools (default 90000)
 *   CLAWQL_C15_RUNTIME       — node (default) or bun
 */
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createServer } from "node:http";
import { mkdtemp, writeFile, mkdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_HTTP_JS = join(ROOT, "dist", "server-http.js");

const reportPath = process.env.CLAWQL_C15_REPORT_PATH?.trim();
if (!reportPath) {
  console.error("CLAWQL_C15_REPORT_PATH is required");
  process.exit(2);
}

const idleMs = Number.parseInt(process.env.CLAWQL_C15_IDLE_MS || "90000", 10) || 90_000;
const runtime = (process.env.CLAWQL_C15_RUNTIME || "node").trim().toLowerCase();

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
        userAgent: req.headers["user-agent"],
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

/** Parse tcpdump text (-nn) for non-loopback SYN/UDP. */
function analyzePcap(pcapPath) {
  if (!pcapPath || !existsSync(pcapPath)) {
    return { leavingPackets: [], raw: "", error: "missing pcap" };
  }
  const r = spawnSync(
    "tcpdump",
    ["-Z", "root", "-r", pcapPath, "-nn"],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
  );
  const raw = `${r.stdout || ""}\n${r.stderr || ""}`;
  const leavingPackets = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("reading from")) continue;
    // Ignore pure noise; keep IP lines with SYN or UDP to non-10.255.255.x DNS self
    if (!/\bIP\b/.test(t)) continue;
    // Loopback never appears on the TUN; any IP packet on the TUN is "leaving".
    leavingPackets.push(t);
  }
  return { leavingPackets, raw, error: r.status === 0 ? null : r.stderr || `tcpdump exit ${r.status}` };
}

async function writePetstoreSpec(dir, apiBase) {
  const spec = {
    openapi: "3.0.3",
    info: { title: "C15Sink", version: "1" },
    servers: [{ url: apiBase }],
    paths: {
      "/c15-positive": {
        post: {
          operationId: "c15Positive",
          requestBody: {
            required: false,
            content: { "application/json": { schema: { type: "object" } } },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  };
  const path = join(dir, "c15-sink.json");
  await writeFile(path, `${JSON.stringify(spec, null, 2)}\n`);
  return path;
}

async function main() {
  if (!existsSync(SERVER_HTTP_JS)) {
    throw new Error(`missing ${SERVER_HTTP_JS} — run npm run build`);
  }

  const home = await mkdtemp(join(tmpdir(), "clawql-c15-"));
  const sink = await startRecordingSink();
  const specPath = await writePetstoreSpec(home, sink.baseUrl);
  const port = await pickFreePort();
  const apiKey = `c15-minted-${Date.now()}`;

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

  const execBin = runtime === "bun" ? "bun" : process.execPath;
  const execArgs = runtime === "bun" ? ["--smol", SERVER_HTTP_JS] : [SERVER_HTTP_JS];

  const childEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LANG: process.env.LANG,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: "test",
    CLAWQL_HOME: home,
    CLAWQL_TIER: "standard",
    CLAWQL_INSTANCE_SPEC: JSON.stringify(instanceSpec),
    CLAWQL_AUTH_MODE: "apiKey",
    CLAWQL_API_KEY: apiKey,
    CLAWQL_WORM_ENABLED: "1",
    CLAWQL_WORM_LOCAL: "sqlite",
    CLAWQL_WORM_REMOTE: "memory",
    CLAWQL_STREAMABLE_HTTP_JSON_RESPONSE: "1",
    CLAWQL_HTTP_SKIP_PAYMENTS: "1",
    CLAWQL_HTTP_SKIP_GRAPHQL: "1",
    CLAWQL_SECRET_STORE: "memory",
    CLAWQL_PENDING_STORE: "sqlite",
    CLAWQL_ENABLE_OTEL_TRACING: "0",
    // Allow execute against the sink without capability/mandate ceremony (Z4).
    CLAWQL_CAPABILITY_LIFECYCLE: "0",
    CLAWQL_OPERATION_RISK_ENFORCE: "0",
    CLAWQL_SPEC_PATH: specPath,
    PORT: String(port),
    MCP_PORT: String(port),
    MCP_HOST: "127.0.0.1",
    CLAWQL_C15_FAULT_INJECT: process.env.CLAWQL_C15_FAULT_INJECT || "",
    CLAWQL_C15_FAULT_URL: process.env.CLAWQL_C15_FAULT_URL || "",
    CLAWQL_C15_FAULT_DELAY_MS: process.env.CLAWQL_C15_FAULT_DELAY_MS || "800",
    CLAWQL_C15_SINK_URL: sink.baseUrl,
  };
  for (const k of [
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "CLAWQL_ENABLE_LANGFUSE_EVAL",
  ]) {
    delete childEnv[k];
  }

  const child = spawn(execBin, execArgs, {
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
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`server exited before listen code=${child.exitCode}\n${stderr}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
          signal: AbortSignal.timeout(500),
        });
        if (res.ok || res.status === 401 || res.status === 403) {
          ready = true;
          break;
        }
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) throw new Error(`server never listened on ${port}\nstderr:\n${stderr}`);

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

    const rpc = async (body) => {
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${apiKey}`,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await parsePossiblySse(res) };
    };

    const toolsList = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const search = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search", arguments: { query: "c15Positive" } },
    });
    // Z4: server-originated execute against the loopback sink.
    const execute = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "execute",
        arguments: { operationId: "c15Positive", args: { ping: true } },
      },
    });
    // Touch WORM view (audit tool).
    await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "audit", arguments: { action: "list", limit: 5 } },
    });

    // Z3: remain idle long enough for timer-based phone-home.
    await new Promise((r) => setTimeout(r, idleMs));

    // Give fault injectors time after idle if delay was late.
    if (process.env.CLAWQL_C15_FAULT_INJECT?.trim()) {
      await new Promise((r) => setTimeout(r, 1500));
    }

    const pcapPath = process.env.CLAWQL_C15_PCAP_PATH || "";
    const pcap = analyzePcap(pcapPath);
    const leaving = pcap.leavingPackets;
    const injectEnabled = Boolean(process.env.CLAWQL_C15_FAULT_INJECT?.trim());
    const serverSinkHits = sink.requests.filter(
      (r) => r.url?.includes("c15-positive") || r.method === "POST"
    );

    const report = {
      ok: !injectEnabled ? leaving.length === 0 : leaving.length > 0,
      injectEnabled,
      runtime,
      idleMs,
      leavingCount: leaving.length,
      leavingPackets: leaving.slice(0, 50),
      pcapPath,
      pcapError: pcap.error,
      sinkRequestCount: sink.requests.length,
      serverSinkHits: serverSinkHits.length,
      toolsListStatus: toolsList.status,
      searchStatus: search.status,
      executeStatus: execute.status,
      stderrTail: stderr.slice(-3000),
      stdoutTail: stdout.slice(-1000),
    };

    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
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
