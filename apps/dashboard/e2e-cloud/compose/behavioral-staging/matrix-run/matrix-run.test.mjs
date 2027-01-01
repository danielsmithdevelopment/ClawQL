/** Runner behavior: `node --test matrix-run.test.mjs`. No stack is needed. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { report } from "./diff-baseline.mjs";
import { maskText } from "./mask-results.mjs";
import { issuedKeySecret, rowsInSource } from "./matrix-lib.mjs";
import { toolAnswer } from "./outside-write.mjs";
import { SCRIPTS, unreachedRows } from "./run-scripts.mjs";

const here = import.meta.dirname;

function runScript(body) {
  const dir = mkdtempSync(join(tmpdir(), "matrix-lib-"));
  const script = join(dir, "probe.mjs");
  writeFileSync(
    script,
    `import { evid, passIfTools, record, section, tool } from ${JSON.stringify(join(here, "matrix-lib.mjs"))};\n${body}`
  );
  const res = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, CLAWQL_BEHAVIORAL_EVIDENCE: dir },
  });
  const read = (name) => readFileSync(join(dir, "_staging", name), "utf8");
  const rows = Object.fromEntries(
    JSON.parse(read("run-results.json")).results.map((r) => [r.id, r])
  );
  return { res, rows, read };
}

test("a missing tool blocks its row, is reported, and does not stop later rows", () => {
  const { res, rows, read } = runScript(`
    const out = tool("no-such-tool-for-matrix", ["-n", "x"]);
    evid("UX-06", "out.txt", out.stdout || out.stderr);
    evid("UX-06", "undefined.txt", undefined);
    passIfTools("UX-06", [out], true, "would pass");
    record("UX-07", true, "next row");
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(rows["UX-06"].status, "blocked");
  assert.match(rows["UX-06"].notes, /no-such-tool-for-matrix is not installed/);
  assert.equal(rows["UX-07"].status, "pass");
  assert.match(read("problems.jsonl"), /missing-tool/);
});

test("a section that throws blocks only the rows it did not reach", () => {
  const { res, rows, read } = runScript(`
    record("EVT-02", true, "earlier result");
    await section(async () => {
      record("EVT-01", true, "reached");
      throw new Error("receiver port in use");
      record("EVT-02", true, "never");
    });
    record("EVT-03", false, "after");
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(rows["EVT-01"].status, "pass");
  assert.equal(rows["EVT-02"].status, "blocked");
  assert.equal(rows["EVT-03"].status, "fail");
  assert.match(read("problems.jsonl"), /receiver port in use/);
});

test("rows a stopped script never recorded are found from its source", () => {
  const source = `record("GW-01", true); passIfTools("GW-02", []); const id = "GW-03";`;
  assert.deepEqual(rowsInSource(source), ["GW-01", "GW-02", "GW-03"]);
  const recorded = [
    JSON.stringify({ script: "a.mjs", id: "GW-01" }),
    JSON.stringify({ script: "b.mjs", id: "GW-02" }),
  ];
  assert.deepEqual(unreachedRows(source, "a.mjs", recorded), ["GW-02", "GW-03"]);
});

test("the first script stopping does not stop the rest, and the job still fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "matrix-run-"));
  for (const file of ["run-matrix.sh", "run-scripts.mjs", "matrix-lib.mjs", "mask-results.mjs", "diff-baseline.mjs", "paths.mjs"]) {
    copyFileSync(join(here, file), join(dir, file));
  }
  SCRIPTS.forEach((script, i) => {
    const path = join(dir, script);
    mkdirSync(dirname(path), { recursive: true });
    const up = "../".repeat(script.split("/").length - 1) || "./";
    writeFileSync(
      path,
      `import { record } from "${up}matrix-lib.mjs";\n${i === 0 ? 'throw new Error("stopped on purpose");' : ""}\nrecord("GW-${i}", process.pid > 0, "ran");\n`
    );
  });
  const baseline = SCRIPTS.map((_, i) => ({ id: `GW-${i}`, status: "pass" }));
  mkdirSync(join(dir, "baseline"));
  writeFileSync(join(dir, "baseline/run-results.json"), JSON.stringify({ results: baseline }));
  const run = () =>
    spawnSync("bash", [join(dir, "run-matrix.sh")], {
      encoding: "utf8",
      env: { ...process.env, CLAWQL_REPO_ROOT: dir, CLAWQL_BEHAVIORAL_EVIDENCE: join(dir, "evidence") },
    });

  const broken = run();
  assert.equal(broken.status, 1, broken.stderr);
  assert.match(broken.stdout, /run-matrix\.mjs: script-stopped: .*stopped on purpose/);
  const rows = JSON.parse(readFileSync(join(dir, "evidence/_staging/run-results.json"), "utf8")).results;
  assert.equal(rows.find((r) => r.id === "GW-0").status, "blocked");
  assert.equal(rows.filter((r) => r.status === "pass").length, SCRIPTS.length - 1);

  const first = join(dir, SCRIPTS[0]);
  writeFileSync(first, readFileSync(first, "utf8").replace(/throw .*;/, ""));
  const healthy = run();
  assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr);
});

test("every listed script exists and none records a constant pass", () => {
  for (const script of SCRIPTS) {
    const source = readFileSync(join(here, script), "utf8");
    assert.doesNotMatch(source, /\brecord\(\s*"[A-Z]+-\d+",\s*(?:"pass"|true),/, script);
    assert.doesNotMatch(source, /\bpassIf\(\s*"[A-Z]+-\d+",\s*true,/, script);
  }
});

test("approve and decline rows are scored only from what the outside service received", () => {
  for (const id of ["REV-02", "REV-03", "REV-07"]) {
    const calls = SCRIPTS.flatMap((script) =>
      readFileSync(join(here, script), "utf8").split("\n").filter((line) => line.includes(`record("${id}"`))
    );
    assert.equal(calls.length, 1, `${id} is recorded ${calls.length} times`);
    assert.match(calls[0], /Writes\.length === [01]\b/, id);
  }
});

test("a tool answer is read from plain JSON and from a server-sent event", () => {
  const body = JSON.stringify({ result: { content: [{ text: '{"status":"declined"}' }] } });
  assert.deepEqual(toolAnswer(body), { status: "declined" });
  assert.deepEqual(toolAnswer(`event: message\ndata: ${body}\n\n`), { status: "declined" });
  assert.match(toolAnswer("<html>502</html>").status, /no tool result: <html>502/);
});

test("the diff separates regressions, unchecked rows, and runner problems", () => {
  const rows = (list) => new Map(list.map(([id, status]) => [id, { id, status, notes: `${id} note` }]));
  const { markdown, regressions } = report({
    baseline: rows([["A-1", "pass"], ["A-2", "pass"], ["A-3", "pass"], ["A-4", "fail"]]),
    current: rows([["A-1", "fail"], ["A-2", "blocked"], ["A-4", "fail"]]),
    problems: [{ script: "x.mjs", kind: "missing-tool", detail: "rg is not installed" }],
  });
  assert.deepEqual(regressions.map((r) => r.id), ["A-1"]);
  assert.match(markdown, /rg is not installed/);
  assert.match(markdown, /\| A-2 \| pass \| blocked \|/);
  assert.match(markdown, /\| A-3 \| pass \| \(not run\) \|/);
  assert.doesNotMatch(markdown, /\| A-4 \|/);
});

test("a reason with pipes and backslashes stays in one table cell", () => {
  const { markdown } = report({
    baseline: new Map([["A-1", { id: "A-1", status: "pass", notes: "" }]]),
    current: new Map([["A-1", { id: "A-1", status: "fail", notes: String.raw`a|b\|c` }]]),
    problems: [],
  });
  assert.ok(markdown.includes(String.raw`| A-1 | pass | fail | a\|b\\\|c |`), markdown);
});

test("a script that needs an API key stops when it cannot get one", () => {
  assert.equal(issuedKeySecret("k", 200, { key: { id: "cqk_1" }, secret: "cqk_1_s" }), "cqk_1_s");
  assert.throws(
    () => issuedKeySecret("k", 400, { error: "permission refused" }),
    /could not issue the API key "k": 400 permission refused/,
  );
  // `key` describes the key. Sent as a bearer token it becomes "[object Object]".
  assert.throws(() => issuedKeySecret("k", 200, { key: { id: "cqk_1" } }), /has no secret/);

  for (const name of SCRIPTS) {
    const source = readFileSync(join(here, name), "utf8");
    const issues = [...source.matchAll(/body: JSON\.stringify\(\{\s*name: [^}]*?scope: \[/g)].length;
    if (!issues || name === "run-matrix.mjs") continue;
    assert.match(source, /issuedKeySecret\(/, `${name} issues a key without checking it got one`);
  }
});

test("token shapes are masked", () => {
  const key = `cqk_${"a".repeat(16)}_${"S".repeat(32)}`;
  const masked = maskText(
    `Bearer abc.def eyJhbGciOi.x.y ${key} https://h/invite?token=tok123&x=1 "inviteToken":"tok456"`
  );
  for (const raw of ["abc.def", "eyJhbGciOi", "SSSS", "tok123", "tok456"]) {
    assert.ok(!masked.includes(raw), `${raw} in ${masked}`);
  }
  assert.ok(masked.includes(`cqk_${"a".repeat(16)}`));
});
