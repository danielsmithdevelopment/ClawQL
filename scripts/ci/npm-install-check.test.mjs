// Runs the check against tiny fake packages: one good release, and one for each way a release broke.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "npm-install-check-test-"));
after(() => rmSync(temp, { recursive: true, force: true }));

const ANSWER = `
export const answer = ({ id, method }, version) => ({ jsonrpc: "2.0", id, result:
  method === "initialize" ? { serverInfo: { name: "fake", version } }
  : method === "tools/list" ? { tools: [{ name: "search" }] }
  : { content: [] } });
`;
const STDIO = `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { answer } from "./answer.mjs";
/* EXTRA */
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id) console.log(JSON.stringify(answer(message, VERSION)));
});
`;
const HTTP = `#!/usr/bin/env node
import { createServer } from "node:http";
import { answer } from "./answer.mjs";
/* EXTRA */
createServer(async (req, res) => {
  if (req.url === "/healthz") return res.end("ok");
  let body = ""; for await (const chunk of req) body += chunk;
  res.end(JSON.stringify(answer(JSON.parse(body), VERSION)));
}).listen(Number(process.env.PORT), process.env.MCP_HOST);
`;

function pack(dir, out, manifest, files) {
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const result = spawnSync("npm", ["pack", "--pack-destination", out], { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

let count = 0;
function check({ stdio = "", http = "", version = "1.0.0", dependencies = {} } = {}) {
  const dir = join(temp, String(count++));
  const out = join(dir, "packed");
  mkdirSync(out, { recursive: true });
  const fill = (source, extra) =>
    source.replace("/* EXTRA */", extra).replaceAll("VERSION", JSON.stringify(version));
  pack(join(dir, "dep"), out, { name: "clawql-dep", version: "1.0.0" }, {});
  pack(
    join(dir, "mcp"),
    out,
    {
      name: "clawql-mcp",
      version: "1.0.0",
      type: "module",
      bin: { "clawql-mcp": "stdio.mjs", "clawql-mcp-http": "http.mjs" },
      dependencies,
    },
    { "answer.mjs": ANSWER, "stdio.mjs": fill(STDIO, stdio), "http.mjs": fill(HTTP, http) }
  );
  return spawnSync(process.execPath, [join(here, "npm-install-check.mjs"), "--packed", out], {
    encoding: "utf8",
    env: { ...process.env, NPM_INSTALL_CHECK_TIMEOUT_MS: "20000" },
  });
}

test("passes a release that installs, starts and answers", () => {
  const result = check({ dependencies: { "clawql-dep": "1.0.0" } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OK clawql-mcp@1\.0\.0 .*stdio \(1 tools\), HTTP \(1 tools\)/);
});

for (const [name, release, message] of [
  [
    "a dependency version that is not published (7.2.0)",
    { dependencies: { "clawql-dep": "^2.0.0" } },
    /npm install failed: .*No matching version found for clawql-dep@\^2\.0\.0/,
  ],
  [
    "an undeclared dependency (7.1.0)",
    { stdio: 'await import("clawql-dep");' },
    /clawql-mcp exited with 1: .*Cannot find package 'clawql-dep'/,
  ],
  [
    "log lines on stdout",
    { stdio: 'console.log("level=WARN hello");' },
    /something other than MCP to stdout: level=WARN hello/,
  ],
  [
    "an HTTP server that does not start",
    { http: 'await import("clawql-dep");' },
    /clawql-mcp-http exited with 1: .*Cannot find package 'clawql-dep'/,
  ],
  ["a wrong reported version", { version: "0.2.0" }, /reports version 0\.2\.0, but 1\.0\.0 is installed/],
]) {
  test(`fails on ${name}`, () => {
    const result = check(release);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
  });
}

test("a failed nightly check of npm opens an issue", () => {
  const workflows = join(here, "../../.github/workflows");
  const name = readFileSync(join(workflows, "npm-latest-check.yml"), "utf8").match(/^name: (.+)$/m)[1];
  const reporter = readFileSync(join(workflows, "nightly-failure-issue.yml"), "utf8");
  const watched = [...reporter.match(/workflows:\s*\[([\s\S]*?)\]/)[1].matchAll(/"([^"]+)"/g)].map(
    (match) => match[1]
  );
  assert.ok(watched.includes(name), `nightly-failure-issue.yml does not watch "${name}"`);
});
