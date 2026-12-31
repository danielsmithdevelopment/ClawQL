#!/usr/bin/env node
/**
 * Install clawql-mcp the way a user does, start it, and use it.
 *
 *   node scripts/ci/npm-install-check.mjs clawql-mcp@latest     # from npm
 *   node scripts/ci/npm-install-check.mjs --packed <dir>        # from locally packed .tgz files
 *
 * --packed serves the .tgz files from a local registry and sends every other package to npm. A
 * dependency that nobody declared, packed or published therefore fails here as it would for a user.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

const NPM = "https://registry.npmjs.org";
const STEP_TIMEOUT_MS = Number(process.env.NPM_INSTALL_CHECK_TIMEOUT_MS ?? 180_000);
const [first, packedDir] = process.argv.slice(2);
if (!first || (first === "--packed" && !packedDir)) {
  console.error("Usage: npm-install-check.mjs <package spec> | --packed <dir>");
  process.exit(2);
}
const spec = first === "--packed" ? "clawql-mcp" : first;

const work = mkdtempSync(join(tmpdir(), "npm-install-check-"));
const children = new Set();
process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
});

function fail(why) {
  console.error(`FAIL ${first === "--packed" ? "packed clawql-mcp" : spec} on Node ${process.version}: ${why}`);
  process.exit(1);
}
process.on("uncaughtException", (error) => fail(error.stack));
process.on("unhandledRejection", (error) => fail(error.message));

function within(promise, what, ms = STEP_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function readPackageJson(tgz) {
  const tar = gunzipSync(tgz);
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const field = (from, length) => tar.toString("utf8", at + from, at + from + length).split("\0")[0];
    const size = parseInt(field(124, 12), 8);
    if (field(0, 100) === "package/package.json") {
      return JSON.parse(tar.toString("utf8", at + 512, at + 512 + size));
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error("package.json not found in the packed file");
}

async function startPackedRegistry(dir) {
  const packed = new Map();
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".tgz"))) {
    const tgz = readFileSync(join(dir, file));
    packed.set(readPackageJson(tgz).name, { file, tgz, manifest: readPackageJson(tgz) });
  }
  if (!packed.has("clawql-mcp")) fail(`no packed clawql-mcp in ${dir}`);
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, NPM).pathname).slice(1);
    const byFile = [...packed.values()].find((entry) => path === `_packed/${entry.file}`);
    if (byFile) return res.end(byFile.tgz);
    const entry = packed.get(path);
    if (!entry) return res.writeHead(307, { location: `${NPM}${req.url}` }).end();
    const { name, version } = entry.manifest;
    const dist = {
      tarball: `http://127.0.0.1:${server.address().port}/_packed/${entry.file}`,
      integrity: `sha512-${createHash("sha512").update(entry.tgz).digest("base64")}`,
    };
    res.setHeader("content-type", "application/json");
    return res.end(
      JSON.stringify({
        name,
        "dist-tags": { latest: version },
        versions: { [version]: { ...entry.manifest, dist } },
      })
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  console.log(`Local registry: ${packed.size} packed packages, everything else from npm`);
  return `http://127.0.0.1:${server.address().port}`;
}

// Nothing from this machine may help the install: no npm config or login, no cache, no ClawQL state.
const home = join(work, "home");
const app = join(work, "app");
mkdirSync(home);
mkdirSync(app);
const env = {
  PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
  HOME: home,
  npm_config_cache: join(work, "npm-cache"),
  npm_config_registry: first === "--packed" ? await startPackedRegistry(packedDir) : NPM,
};

function start(command, args, extraEnv = {}) {
  const child = spawn(command, args, { cwd: app, env: { ...env, ...extraEnv } });
  children.add(child);
  const log = { stdout: "", stderr: "" };
  child.stdout.on("data", (data) => (log.stdout += data));
  child.stderr.on("data", (data) => (log.stderr += data));
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return { child, log, exited };
}

/** The line that names the cause, out of a long npm or Node error. */
function cause(text) {
  const lines = text.split("\n").map((line) => line.trim());
  const known = /Cannot find (package|module)|does not provide an export|No matching version|is not in this registry|404 {2}/;
  return lines.find((l) => known.test(l)) ?? lines.find((l) => /error/i.test(l)) ?? lines.at(-1);
}

function mustKeepRunning(server, name) {
  server.exited.then((code) => {
    if (children.has(server.child)) fail(`${name} exited with ${code}: ${cause(server.log.stderr)}`);
  });
}

function stop(server) {
  children.delete(server.child);
  server.child.kill("SIGKILL");
}

/** initialize, tools/list and one real call, over whichever transport `send` speaks. */
async function useServer(transport, send, expectedVersion) {
  const rpc = async (id, method, params) => {
    const reply = await within(send({ jsonrpc: "2.0", id, method, params }), `${transport} ${method}`);
    if (!reply?.result) fail(`${transport} ${method} failed: ${JSON.stringify(reply).slice(0, 300)}`);
    return reply.result;
  };
  const { serverInfo } = await rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "npm-install-check", version: "1" },
  });
  if (serverInfo.version !== expectedVersion) {
    fail(`${transport} reports version ${serverInfo.version}, but ${expectedVersion} is installed`);
  }
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const { tools } = await rpc(2, "tools/list", {});
  if (!tools.some((tool) => tool.name === "search")) fail(`${transport} lists no search tool`);
  const call = await rpc(3, "tools/call", {
    name: "search",
    arguments: { query: "create issue", limit: 1 },
  });
  if (call.isError) fail(`${transport} search failed: ${JSON.stringify(call).slice(0, 300)}`);
  return tools.length;
}

async function checkStdio(expectedVersion) {
  const server = start(join(app, "node_modules/.bin/clawql-mcp"), []);
  mustKeepRunning(server, "clawql-mcp");
  const waiting = new Map();
  let partial = "";
  server.child.stdout.on("data", (data) => {
    const lines = (partial + data).split("\n");
    partial = lines.pop();
    for (const line of lines.filter((l) => l.trim())) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fail(`clawql-mcp wrote something other than MCP to stdout: ${line.slice(0, 200)}`);
      }
      waiting.get(message.id)?.(message);
    }
  });
  const tools = await useServer(
    "stdio",
    (message) => {
      const reply = new Promise((resolve) => waiting.set(message.id, resolve));
      server.child.stdin.write(`${JSON.stringify(message)}\n`);
      return message.id === undefined ? undefined : reply;
    },
    expectedVersion
  );
  if (partial.trim()) fail(`clawql-mcp left text on stdout: ${partial.slice(0, 200)}`);
  stop(server);
  return tools;
}

function freePort() {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** The HTTP server loads modules that stdio does not, so it can break on its own. */
async function checkHttp(expectedVersion) {
  const port = await freePort();
  const key = "npm-install-check";
  const server = start(join(app, "node_modules/.bin/clawql-mcp-http"), [], {
    PORT: String(port),
    MCP_HOST: "127.0.0.1",
    CLAWQL_AUTH_MODE: "apiKey",
    CLAWQL_API_KEY: key,
  });
  mustKeepRunning(server, "clawql-mcp-http");
  const url = `http://127.0.0.1:${port}`;
  const ready = async () => {
    for (;;) {
      if (await fetch(`${url}/healthz`).then((r) => r.ok, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  await within(ready(), "clawql-mcp-http startup");
  let session;
  const tools = await useServer(
    "HTTP",
    async (message) => {
      const response = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${key}`,
          ...(session && { "mcp-session-id": session }),
        },
        body: JSON.stringify(message),
      });
      session = response.headers.get("mcp-session-id") ?? session;
      const text = await response.text();
      if (message.id === undefined) return undefined;
      const event = text.split("\n").find((line) => line.startsWith("data:"));
      try {
        return JSON.parse(event ? event.slice(5) : text);
      } catch {
        return fail(`HTTP ${message.method} returned ${response.status}: ${text.slice(0, 200)}`);
      }
    },
    expectedVersion
  );
  stop(server);
  return tools;
}

writeFileSync(join(app, "package.json"), '{"private":true}\n');
const install = start("npm", ["install", spec, "--no-audit", "--no-fund"]);
const code = await within(install.exited, "npm install", 900_000);
children.delete(install.child);
if (code !== 0) fail(`npm install failed: ${cause(install.log.stderr)}`);
const { version } = JSON.parse(readFileSync(join(app, "node_modules/clawql-mcp/package.json"), "utf8"));

const stdioTools = await checkStdio(version);
const httpTools = await checkHttp(version);
console.log(
  `OK clawql-mcp@${version} on Node ${process.version}: installed, stdio (${stdioTools} tools), HTTP (${httpTools} tools)`
);
process.exit(0);
