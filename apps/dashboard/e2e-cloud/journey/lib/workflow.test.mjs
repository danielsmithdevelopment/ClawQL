import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const workflowPath = join(here, "../../../../../.github/workflows/launch-journey.yml");

function jobBlock(yml, jobId) {
  const start = yml.search(new RegExp(`^  ${jobId}:`, "m"));
  assert.notEqual(start, -1, `missing job ${jobId}`);
  const rest = yml.slice(start + 1);
  const next = rest.search(/^  [A-Za-z0-9_-]+:/m);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

function journeyIf(yml) {
  const block = jobBlock(yml, "journey");
  const start = block.indexOf("    if: >-");
  assert.notEqual(start, -1, "the full journey job has no if");
  const end = block.indexOf("    runs-on:", start);
  return block.slice(start, end);
}

describe("launch journey CI", () => {
  it("runs only the guard tests on a pull request without the full-run label", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.match(yml, /^  pull_request:$/m);
    assert.match(yml, /name: Journey guards/);
    assert.doesNotMatch(yml, /^  boot:$/m);
    const condition = journeyIf(yml);
    assert.match(
      condition,
      /github\.event_name == 'pull_request' && contains\(github\.event\.pull_request\.labels\.\*\.name, 'full-run'\)/
    );
    assert.doesNotMatch(condition, /draft|ready_for_review/);
  });

  it("starts the full journey by hand, by the full-run label, and once a night", async () => {
    const yml = await readFile(workflowPath, "utf8");
    // Without "labeled", adding the label would not start a run.
    assert.match(yml, /^    types: \[opened, synchronize, reopened, labeled\]$/m);
    assert.match(yml, /^  workflow_dispatch:$/m);
    assert.match(yml, /^  schedule:$/m);
    assert.equal((yml.match(/- cron:/g) ?? []).length, 1);
    const condition = journeyIf(yml);
    assert.match(condition, /github\.event_name == 'workflow_dispatch'/);
    assert.match(condition, /github\.event_name == 'schedule'/);
  });

  it("skips the nightly run when main has not changed since the last successful one", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const journey = jobBlock(yml, "journey");
    assert.match(journey, /gh run list --workflow launch-journey\.yml --branch main/);
    assert.match(journey, /--status success/);
    assert.match(journey, /git diff --quiet "\$\{last\}" "\$\{GITHUB_SHA\}"/);
    assert.match(journey, /echo "run=false" >> "\$\{GITHUB_OUTPUT\}"/);
    for (const step of ["Boot production images", "Run Stage 1 journey"]) {
      const at = journey.indexOf(`- name: ${step}`);
      assert.notEqual(at, -1, step);
      assert.match(journey.slice(at, at + 120), /if: steps\.changed\.outputs\.run != 'false'/);
    }
  });

  it("keeps every journey check, and uploads this run's results even when it fails", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const journey = jobBlock(yml, "journey");
    assert.match(journey, /CLAWQL_JOURNEY_DOCLING: "1"/);
    assert.match(journey, /run: node apps\/dashboard\/e2e-cloud\/journey\/run\.mjs$/m);
    assert.doesNotMatch(journey, /continue-on-error|BOOT_ONLY|SKIP_BUILD|\|\| true/);
    const upload = journey.split("- name: Upload journey results")[1];
    assert.match(upload, /if: \$\{\{ always\(\) && steps\.changed\.outputs\.run != 'false' \}\}/);
    assert.match(upload, /journey\/results\/stage-1\.json$/m);
    assert.match(upload, /journey\/results\/fakes\/$/m);
    assert.doesNotMatch(upload, /path:.*stage-1-run/);
    assert.doesNotMatch(journey, /secrets\./);
  });
});

describe("launch journey nightly failures", () => {
  it("opens an issue when the nightly run fails", async () => {
    const name = /^name: (.+)$/m.exec(await readFile(workflowPath, "utf8"))[1];
    const reporter = await readFile(
      join(dirname(workflowPath), "nightly-failure-issue.yml"),
      "utf8"
    );
    // GitHub matches workflows by this name, so a rename must change both files.
    // Prettier may wrap the list onto the next line once it grows past one line.
    const watched = [.../workflows:\s*\[([\s\S]*?)\]/m.exec(reporter)[1].matchAll(/"([^"]+)"/g)].map(
      (match) => match[1]
    );
    assert.ok(watched.includes(name), `nightly-failure-issue.yml does not watch "${name}"`);
  });
});
