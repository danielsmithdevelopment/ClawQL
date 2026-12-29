import assert from "node:assert/strict";
import test from "node:test";

import {
  ALLOWED,
  applyAllowed,
  findDirectStoreAccess,
  readAllowlist,
  storeNames,
} from "./check-state-direct-reads.mjs";

const names = new Set(["erasure-deny.json", "meta.json"]);
const calls = (files) =>
  findDirectStoreAccess(files, names).map((hit) => `${hit.file}:${hit.line} ${hit.call}`);

test("finds the deletion-record bypass this check was written for", () => {
  const files = {
    "shred.ts": `
import { readFile, writeFile } from "node:fs/promises";
function denyListPath(vault: string): string {
  return join(vault, ".clawql", "erasure-deny.json");
}
function readJson(path: string) {
  return fromPromise(async () => JSON.parse(await readFile(path, "utf8")));
}
export const load = (vault: string) => readJson(denyListPath(vault));
export const save = (vault: string, body: string) => writeFile(denyListPath(vault), body);
`,
  };
  assert.deepEqual(calls(files), ["shred.ts:7 readFile", "shred.ts:10 writeFile"]);
});

test("follows a path through a constant, an import, a field, a default, and a temp file", () => {
  const files = {
    "paths.ts": `
const FILE = "erasure-deny.json";
export function resolveDenyPath(home: string) { return join(home, FILE); }
`,
    "store.ts": `
class Store {
  private readonly file;
  constructor(home: string) { this.file = resolveDenyPath(home); }
  load() { return fs.readFileSync(this.file); }
}
async function save(body: string, target = resolveDenyPath("/h")) {
  const tmp = \`\${target}.tmp\`;
  await writeFile(tmp, body);
  await rename(tmp, target);
}
`,
  };
  assert.deepEqual(calls(files), [
    "store.ts:5 readFileSync",
    "store.ts:9 writeFile",
    "store.ts:10 rename",
  ]);
});

test("accepts the shared helper, other files, and a same-named variable elsewhere", () => {
  const files = {
    "good.ts": `
const denyPath = (home: string) => join(home, "erasure-deny.json");
export const load = (home: string) => readJsonObjectFile(denyPath(home));
export async function parsed(home: string) {
  const body = await readJsonObjectFile(denyPath(home));
  await writeFile(join(home, "report.txt"), JSON.stringify(body));
}
`,
    "other.ts": `
const FILE = "notes.txt";
export function read(path: string) { return readFile(path); }
read(join("/h", FILE));
`,
    "uses-path.ts": `
const FILE = "erasure-deny.json";
export const show = () => console.log(FILE);
`,
  };
  assert.deepEqual(calls(files), []);
});

test("an exception covers only its own call, and a stale one is reported", () => {
  const hits = [
    { file: "a.ts", line: 1, text: "readFile(path)" },
    { file: "a.ts", line: 2, text: "writeFile(path, body)" },
  ];
  const { refused, unused } = applyAllowed(hits, [
    { file: "a.ts", text: "readFile(path" },
    { file: "gone.ts", text: "readFile(path" },
  ]);
  assert.deepEqual(refused, [hits[1]]);
  assert.deepEqual(unused, [{ file: "gone.ts", text: "readFile(path" }]);
});

test("every exception has a reason", () => {
  for (const entry of ALLOWED) assert.ok(entry.reason?.length > 20, `${entry.file} ${entry.text}`);
});

test("reads store names from the allowlist source, and fails if it cannot", () => {
  const source = `const POSTGRES_STATE_FILES = new Set(["Auth/identities.json"]);`;
  assert.deepEqual([...storeNames(readAllowlist(source), [])], ["identities.json"]);
  assert.throws(() => readAllowlist("const other = 1;"), /POSTGRES_STATE_FILES not found/);
});
