// Runs the publish script against a fake `npm`, so nothing here can reach the registry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");
const order = JSON.parse(readFileSync(join(here, "npm-publish-order.json"), "utf8")).packages;
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();

const FAKE_NPM = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const [cmd, ...args] = process.argv.slice(2);
const s = JSON.parse(process.env.FAKE_NPM);
const die = (text) => { console.error(text); process.exit(1); };
if (cmd === "view") {
  const name = args[0].slice(0, args[0].lastIndexOf("@"));
  if (s.viewError) die("npm error code ENOTFOUND");
  if (!s.published?.[name]) die("npm error code E404");
  console.log(JSON.stringify(s.published[name]));
} else if (cmd === "pack" && args.includes("--dry-run")) {
  console.log(JSON.stringify([{ integrity: "sha512-local" }]));
} else if (cmd === "pack") {
  fs.writeFileSync(path.join(args[args.indexOf("--pack-destination") + 1], "clawql-mcp-0.0.0.tgz"), "");
} else if (cmd === "publish") {
  const name = args[0] === "-w" ? args[1] : "clawql-mcp";
  if (s.fail?.[name]) die(s.fail[name]);
  fs.appendFileSync(process.env.FAKE_NPM_LOG, name + "\\n");
} else die("unexpected npm " + cmd);
`;

function release(state, args = []) {
  const dir = mkdtempSync(join(tmpdir(), "fake-npm-"));
  const log = join(dir, "log");
  writeFileSync(join(dir, "npm"), FAKE_NPM);
  chmodSync(join(dir, "npm"), 0o755);
  const result = spawnSync(process.execPath, [join(here, "npm-publish-workspace.mjs"), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      FAKE_NPM: JSON.stringify(state),
      FAKE_NPM_LOG: log,
    },
  });
  const published = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { ...result, published };
}

test("publishes every package in order, clawql-mcp last", () => {
  const run = release({});
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.published, order);
  assert.equal(run.published.at(-1), "clawql-mcp");
});

for (const [why, text] of [
  ["is refused by npm", "npm error code E404"],
  ["has no login", "npm error code ENEEDAUTH"],
  ["already exists", "npm error cannot publish over the previously published versions"],
]) {
  test(`stops and does not publish clawql-mcp when mcp-grpc-transport ${why}`, () => {
    const run = release({ fail: { "mcp-grpc-transport": text } });
    assert.equal(run.status, 1);
    assert.deepEqual(run.published, order.slice(0, order.indexOf("mcp-grpc-transport")));
    assert.match(run.stderr, /mcp-grpc-transport@\S+ was not published/);
    assert.match(run.stderr, /Published in this run: clawql-merkle@/);
  });
}

test("fails when clawql-mcp itself is refused", () => {
  const run = release({ fail: { "clawql-mcp": "npm error 403 Forbidden" } });
  assert.equal(run.status, 1);
  assert.equal(run.published.includes("clawql-mcp"), false);
});

test("publishes nothing when a version is on npm with different contents", () => {
  const old = { gitHead: "older", "dist.integrity": "sha512-older" };
  const run = release({ published: { "clawql-ouroboros": old } });
  assert.equal(run.status, 1);
  assert.deepEqual(run.published, []);
  assert.match(run.stderr, /different contents: clawql-ouroboros@/);
});

test("continues a stopped release and skips unchanged packages", () => {
  const run = release({
    published: {
      "clawql-merkle": { gitHead: head, "dist.integrity": "sha512-ci" },
      "clawql-providers": { gitHead: "older", "dist.integrity": "sha512-local" },
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.published, order.slice(2));
});

test("refuses a clawql-mcp version that is already released", () => {
  const run = release({ published: { "clawql-mcp": { "dist.integrity": "sha512-any" } } });
  assert.equal(run.status, 1);
  assert.deepEqual(run.published, []);
});

test("publishes nothing when npm cannot be checked", () => {
  const run = release({ viewError: true });
  assert.equal(run.status, 1);
  assert.deepEqual(run.published, []);
  assert.match(run.stderr, /could not check/);
});

test("--dry-run publishes nothing", () => {
  const run = release({}, ["--dry-run"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.published, []);
});

test("each package comes after the workspace packages it depends on", () => {
  for (const [index, name] of order.entries()) {
    const path = name === "clawql-mcp" ? "package.json" : `packages/${name}/package.json`;
    const { dependencies = {} } = JSON.parse(readFileSync(join(root, path), "utf8"));
    for (const dep of Object.keys(dependencies).filter((d) => order.includes(d))) {
      assert.ok(order.indexOf(dep) < index, `${name} is listed before its dependency ${dep}`);
    }
  }
});
