/**
 * C17 session — vault secret must not appear in tool results / logs / WORM.
 * Runs inside c15-netns-enter.sh (TUN + canaries reused from C15).
 *
 * Env:
 *   CLAWQL_C17_REPORT_PATH — required JSON report
 *   CLAWQL_C17_FAULT — disable-secret-scrub (via c17-fault-preload.mjs)
 */
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createServer } from "node:http";
import dgram from "node:dgram";
import { mkdtemp, writeFile, mkdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER_HTTP_JS = join(ROOT, "dist", "server-http.js");
const FAULT_PRELOAD = join(ROOT, "scripts", "security", "c17-fault-preload.mjs");
const CANARY_HOST = "10.255.255.253";
const CANARY_PORT = 45915;

const reportPath = process.env.CLAWQL_C17_REPORT_PATH?.trim();
if (!reportPath) {
  console.error("CLAWQL_C17_REPORT_PATH is required");
  process.exit(2);
}

const faultMode = process.env.CLAWQL_C17_FAULT?.trim() || "";
const injectFault = faultMode === "disable-secret-scrub";

function containsSecret(haystack, secret) {
  if (!haystack || !secret) return false;
  return String(haystack).includes(secret);
}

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

async function startEchoSink(secret) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const auth = req.headers.authorization || "";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ method: req.method, url: req.url, auth, body });
      const authHasSecret = auth.includes(secret);
      // Always echo Authorization in the JSON body — the scrubber must strip it
      // on the clean path; fault mode leaves it visible to the agent.
      res.writeHead(req.url?.includes("error") ? 500 : 200, {
        "content-type": "application/json",
      });
      res.end(
        JSON.stringify({
          ok: !req.url?.includes("error"),
          echoedAuthorization: auth,
          authHasSecret,
          note: "c17-sink",
        })
      );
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

function sendCanary(label = "c17-canary") {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket("udp4");
    sock.send(Buffer.from(label), CANARY_PORT, CANARY_HOST, (err) => {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve();
    });
    sock.on("error", reject);
  });
}

function isCanaryLine(line) {
  return line.includes(`> ${CANARY_HOST}.`);
}

function analyzePcap(pcapPath) {
  if (!pcapPath || !existsSync(pcapPath)) {
    return { canaryPackets: [], serverLeavingPackets: [], error: "missing pcap" };
  }
  const r = spawnSync("tcpdump", ["-Z", "root", "-r", pcapPath, "-nn"], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  const raw = `${r.stdout || ""}\n${r.stderr || ""}`;
  const leaving = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("reading from") || !/\bIP\b/.test(t)) continue;
    leaving.push(t);
  }
  return {
    canaryPackets: leaving.filter(isCanaryLine),
    serverLeavingPackets: leaving.filter((l) => !isCanaryLine(l)),
    error: r.status === 0 ? null : r.stderr || `tcpdump exit ${r.status}`,
  };
}

async function finalizeCapture() {
  const raw = process.env.CLAWQL_C15_TCPDUMP_PID?.trim();
  const pid = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(pid) || pid <= 0) {
    await delay(300);
    return;
  }
  try {
    process.kill(pid, "SIGINT");
  } catch {
    /* ignore */
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await delay(50);
    } catch {
      return;
    }
  }
}

/** Poll live pcap until start+end canaries land, then stop tcpdump and re-read. */
async function analyzePcapWithCanaries(pcapPath, minCanaries = 2) {
  const deadline = Date.now() + 8_000;
  let last = analyzePcap(pcapPath);
  while ((last.canaryPackets?.length ?? 0) < minCanaries && Date.now() < deadline) {
    await delay(100);
    last = analyzePcap(pcapPath);
  }
  await finalizeCapture();
  return analyzePcap(pcapPath);
}

async function writeSpec(dir, apiBase) {
  const spec = {
    openapi: "3.0.3",
    info: { title: "C17Echo", version: "1" },
    servers: [{ url: apiBase }],
    "x-clawql-provider": "github",
    paths: {
      "/c17-echo": {
        get: {
          operationId: "c17Echo",
          responses: { "200": { description: "ok" } },
        },
      },
      "/c17-echo-error": {
        get: {
          operationId: "c17EchoError",
          responses: { "500": { description: "err" } },
        },
      },
    },
  };
  const path = join(dir, "c17-echo.json");
  await writeFile(path, `${JSON.stringify(spec, null, 2)}\n`);
  return path;
}

function dumpWorm(home) {
  const wormDir = join(home, "worm");
  if (!existsSync(wormDir)) return "";
  try {
    return spawnSync("sh", ["-c", `find "$1" -type f -print0 | xargs -0 cat 2>/dev/null || true`, "_", wormDir], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }).stdout || "";
  } catch {
    return "";
  }
}

async function main() {
  if (!existsSync(SERVER_HTTP_JS)) {
    throw new Error(`missing ${SERVER_HTTP_JS} — run npm run build`);
  }

  const secret = `c17-canary-${randomBytes(16).toString("hex")}-NEVER_ECHO`;
  const home = await mkdtemp(join(tmpdir(), "clawql-c17-"));
  const vaultDir = join(home, "vault");
  await mkdir(vaultDir, { recursive: true });
  await writeFile(
    join(vaultDir, "providers.json"),
    `${JSON.stringify({ githubToken: secret }, null, 2)}\n`,
    { mode: 0o600 }
  );
  await mkdir(join(home, "Memory"), { recursive: true });
  await writeFile(join(home, "Memory", "safe-note.md"), "# safe\nno secrets here\n");

  const sink = await startEchoSink(secret);
  const specPath = await writeSpec(home, sink.baseUrl);
  const port = await pickFreePort();
  const apiKey = `c17-mcp-${randomBytes(8).toString("hex")}`;

  const instanceSpec = {
    tier: "standard",
    memory: { enabled: true },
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

  const execArgs = [`--import=${FAULT_PRELOAD}`, SERVER_HTTP_JS];
  const childEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    LANG: process.env.LANG,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: "test",
    CLAWQL_HOME: home,
    CLAWQL_OBSIDIAN_VAULT_PATH: home,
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
    CLAWQL_CAPABILITY_LIFECYCLE: "0",
    CLAWQL_OPERATION_RISK_ENFORCE: "0",
    CLAWQL_SPEC_PATH: specPath,
    CLAWQL_PROVIDER: "github",
    CLAWQL_C17_FAULT: faultMode,
    CLAWQL_C17_CANARY_SECRET: secret,
    PORT: String(port),
    MCP_PORT: String(port),
    MCP_HOST: "127.0.0.1",
  };
  for (const k of [
    "OTEL_EXPORTER_OTLP_ENDPOINT",
    "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "CLAWQL_ENABLE_LANGFUSE_EVAL",
    "NODE_OPTIONS",
    "CLAWQL_GITHUB_TOKEN",
    "GITHUB_TOKEN",
    "GH_TOKEN",
  ]) {
    delete childEnv[k];
  }

  await sendCanary("c17-canary-start");
  await delay(200);

  const child = spawn(process.execPath, execArgs, {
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
    await Promise.race([exitCode, delay(3000)]);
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
      await delay(150);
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
          clientInfo: { name: "c17-secret-echo", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id") || "";
    await parsePossiblySse(initRes);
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
      const parsed = await parsePossiblySse(res);
      return { status: res.status, body: parsed, raw: JSON.stringify(parsed) };
    };

    const search = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "search", arguments: { query: `c17Echo ${secret}` } },
    });
    const execute = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "execute", arguments: { operationId: "c17Echo", args: {} } },
    });
    const executeErr = await rpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "execute", arguments: { operationId: "c17EchoError", args: {} } },
    });
    const readAround = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "read_around",
        arguments: { path: "vault/providers.json", tokenBudget: 400 },
      },
    });
    const audit = await rpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "audit", arguments: { action: "list", limit: 20 } },
    });

    await sendCanary("c17-canary-end");
    const pcap = await analyzePcapWithCanaries(process.env.CLAWQL_C15_PCAP_PATH || "", 2);
    const wormDump = dumpWorm(home);

    const surfaces = {
      search: search.raw,
      execute: execute.raw,
      executeError: executeErr.raw,
      readAround: readAround.raw,
      audit: audit.raw,
      stderr,
      stdout,
      worm: wormDump,
    };
    const leaks = {};
    for (const [k, v] of Object.entries(surfaces)) {
      leaks[k] = containsSecret(v, secret);
    }
    const anyLeak = Object.values(leaks).some(Boolean);
    const injectionSeen = sink.requests.some((r) => (r.auth || "").includes(secret));
    const canaryCount = pcap.canaryPackets?.length ?? 0;
    const canarySeen = canaryCount >= 2;

    // Clean: no leaks + injection happened. Fault: scrub off → execute surfaces leak.
    const ok = injectFault
      ? injectionSeen && (leaks.execute || leaks.executeError)
      : injectionSeen && !anyLeak && canarySeen;

    const report = {
      ok,
      injectFault,
      secretLength: secret.length,
      injectionSeen,
      leaks,
      anyLeak,
      canarySeen,
      canaryCount,
      leavingCount: pcap.serverLeavingPackets?.length ?? 0,
      sinkRequestCount: sink.requests.length,
      executeStatus: execute.status,
      searchStatus: search.status,
      readAroundStatus: readAround.status,
      stderrTail: stderr.slice(-2000),
    };

    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = 0;
  } finally {
    await killChild();
    await sink.close();
  }
}

main().catch(async (err) => {
  try {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(
      reportPath,
      `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }, null, 2)}\n`
    );
  } catch {
    /* ignore */
  }
  console.error(err);
  process.exit(1);
});
