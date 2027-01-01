import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";

const here = import.meta.dirname;
const workflows = join(here, "../../.github/workflows");
let repo;
let base;
let unrelated;
let storage;

const git = (...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], {
    cwd: repo,
    encoding: "utf8",
  }).trim();

function commit(path, text, from) {
  if (from) git("checkout", "-q", "--detach", from);
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
  git("add", "-A");
  git("commit", "-qm", path, "--no-gpg-sign", "--no-verify", "--allow-empty");
  return git("rev-parse", "HEAD");
}

/** `runs` replaces what `gh` reports, newest first. */
function shouldRun(env, runs = []) {
  const bin = join(repo, ".git", "bin");
  mkdirSync(bin, { recursive: true });
  const jobs = runs.map(
    (run, i) =>
      `${i}) echo '${JSON.stringify({ jobs: [{ name: "Full suites with state in Postgres", conclusion: run.result }] })}' ;;`
  );
  const list = runs.map((run, i) => ({
    databaseId: i,
    headSha: run.sha,
    event: run.event ?? "schedule",
  }));
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
filter="\${!#}"
if [ "$2" = list ]; then echo '${JSON.stringify(list)}'; else
  case "$3" in
${jobs.join("\n")}
  esac
fi | jq -r "$filter"
`
  );
  chmodSync(join(bin, "gh"), 0o755);
  const run = spawnSync("bash", [join(here, "postgres-suites-should-run.sh")], {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_SHA: base,
      ...env,
    },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^run=(true|false)\n$/);
  return run.stdout === "run=true\n";
}

const pr = (head, extra = {}) => ({
  GITHUB_EVENT_NAME: "pull_request",
  PR_ACTION: "synchronize",
  PR_ADDED_LABEL: "",
  PR_LABELLED: "false",
  PR_DRAFT: "false",
  PR_BASE_SHA: base,
  PR_HEAD_SHA: head,
  ...extra,
});

before(() => {
  repo = mkdtempSync(join(tmpdir(), "clawql-pg-suites-"));
  git("init", "-q");
  const detect = "scripts/ci/touches-state-storage.sh";
  base = commit(detect, readFileSync(join(here, "touches-state-storage.sh"), "utf8"));
  unrelated = commit("src/math.ts", "export const one = 1;\n", base);
  storage = commit("src/store.ts", "updateJsonObject;\n", base);
});
after(() => rmSync(repo, { recursive: true, force: true }));

describe("when the Postgres suites run", () => {
  it("by hand", () => {
    assert.equal(shouldRun({ GITHUB_EVENT_NAME: "workflow_dispatch" }), true);
  });

  it("on pull requests that touch storage or have the full-run label", () => {
    assert.equal(shouldRun(pr(unrelated)), false);
    assert.equal(shouldRun(pr(storage)), true);
    assert.equal(shouldRun(pr(storage, { PR_DRAFT: "true" })), false);
    assert.equal(shouldRun(pr(unrelated, { PR_LABELLED: "true" })), true);
    const added = { PR_ACTION: "labeled", PR_LABELLED: "true" };
    assert.equal(shouldRun(pr(unrelated, { ...added, PR_ADDED_LABEL: "full-run" })), true);
    assert.equal(shouldRun(pr(unrelated, { ...added, PR_ADDED_LABEL: "other" })), false);
  });

  it("at night, unless the last run of the suites passed on the same code", () => {
    const night = { GITHUB_EVENT_NAME: "schedule", GITHUB_SHA: storage };
    assert.equal(shouldRun(night), true);
    assert.equal(shouldRun(night, [{ sha: base, result: "success" }]), true);
    assert.equal(shouldRun(night, [{ sha: storage, result: "success" }]), false);
    // A night that was skipped proves nothing about its commit.
    const skipped = { sha: storage, result: "skipped" };
    assert.equal(shouldRun(night, [skipped, { sha: base, result: "success" }]), true);
    assert.equal(shouldRun(night, [skipped, { sha: storage, result: "success" }]), false);
    const failed = { sha: storage, result: "failure", event: "workflow_dispatch" };
    assert.equal(shouldRun(night, [failed, { sha: storage, result: "success" }]), true);
  });
});

describe("Postgres suites workflow", () => {
  const yml = readFileSync(join(workflows, "postgres-suites.yml"), "utf8");

  it("never starts on a push, and starts when the label is added", () => {
    assert.doesNotMatch(yml, /^  push:/m);
    assert.match(yml, /types: \[.*labeled\]/);
    assert.match(yml, /'full-run'/);
  });

  it("names its job the way the nightly comparison does", () => {
    const script = readFileSync(join(here, "postgres-suites-should-run.sh"), "utf8");
    const job = /^job_name="(.+)"$/m.exec(script)[1];
    assert.ok(yml.includes(`    name: ${job}\n`));
    assert.match(script, /--workflow postgres-suites\.yml/);
  });

  it("opens an issue when the nightly run fails", () => {
    const name = /^name: (.+)$/m.exec(yml)[1];
    const reporter = readFileSync(join(workflows, "nightly-failure-issue.yml"), "utf8");
    // Prettier wraps the list onto the next line once it no longer fits on one line.
    const watched = [.../workflows:\s*\[([\s\S]*?)\]/m.exec(reporter)[1].matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]
    );
    assert.ok(watched.includes(name));
  });
});
