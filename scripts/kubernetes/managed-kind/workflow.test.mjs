import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workflowPath = join(here, "../../../.github/workflows/managed-kind.yml");

function jobBlock(yml, jobId) {
  const start = yml.search(new RegExp(`^  ${jobId}:`, "m"));
  assert.notEqual(start, -1, `missing job ${jobId}`);
  const rest = yml.slice(start + 1);
  const next = rest.search(/^  [A-Za-z0-9_-]+:/m);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

function fullRunIf(yml) {
  const block = jobBlock(yml, "managed-kind");
  const start = block.indexOf("    if: >-");
  assert.notEqual(start, -1, "the full kind job has no if");
  const end = block.indexOf("    runs-on:", start);
  return block.slice(start, end);
}

describe("managed kind CI", () => {
  it("runs only the guard tests on a pull request without the full-run label", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.match(yml, /^  pull_request:$/m);
    assert.match(yml, /name: Managed kind guards/);
    assert.match(yml, /run: bash scripts\/kubernetes\/managed-kind\/guards\.sh/);
    const condition = fullRunIf(yml);
    assert.match(
      condition,
      /github\.event_name == 'pull_request' && contains\(github\.event\.pull_request\.labels\.\*\.name, 'full-run'\)/
    );
    assert.doesNotMatch(condition, /draft|ready_for_review/);
  });

  it("starts the full kind run by hand, by the full-run label, and once a night", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.match(yml, /^    types: \[opened, synchronize, reopened, labeled\]$/m);
    assert.match(yml, /^  workflow_dispatch:$/m);
    assert.match(yml, /^  schedule:$/m);
    assert.equal((yml.match(/- cron:/g) ?? []).length, 1);
    assert.doesNotMatch(yml, /^  push:$/m);
    const condition = fullRunIf(yml);
    assert.match(condition, /github\.event_name == 'workflow_dispatch'/);
    assert.match(condition, /github\.event_name == 'schedule'/);
  });

  it("skips the nightly run when main has not changed since the last successful one", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const job = jobBlock(yml, "managed-kind");
    assert.match(job, /gh run list --workflow managed-kind\.yml --branch main/);
    assert.match(job, /--status success/);
    assert.match(job, /git diff --quiet "\$\{last\}" "\$\{GITHUB_SHA\}"/);
    assert.match(job, /echo "run=false" >> "\$\{GITHUB_OUTPUT\}"/);
    for (const step of [
      "Free disk space",
      "Install the chart, sign in, and answer a chat",
    ]) {
      const at = job.indexOf(`- name: ${step}`);
      assert.notEqual(at, -1, step);
      assert.match(job.slice(at, at + 160), /if: steps\.changed\.outputs\.run != 'false'/);
    }
  });

  it("keeps the full kind checks, and uploads logs even when the run fails", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const job = jobBlock(yml, "managed-kind");
    assert.match(job, /run: bash scripts\/kubernetes\/test-managed-kind\.sh/);
    assert.doesNotMatch(job, /continue-on-error|SKIP_BUILD|\|\| true/);
    const upload = job.split("- name: Upload logs and results")[1];
    assert.match(upload, /if: \$\{\{ always\(\) && steps\.changed\.outputs\.run != 'false' \}\}/);
    assert.match(job, /Delete the cluster/);
  });
});

describe("managed kind nightly failures", () => {
  it("opens an issue when the nightly run fails", async () => {
    const name = /^name: (.+)$/m.exec(await readFile(workflowPath, "utf8"))[1];
    const reporter = await readFile(
      join(dirname(workflowPath), "nightly-failure-issue.yml"),
      "utf8"
    );
    const watched = [.../workflows:\s*\[([\s\S]*?)\]/.exec(reporter)[1].matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]
    );
    assert.ok(watched.includes(name), `nightly-failure-issue.yml does not watch "${name}"`);
  });
});
