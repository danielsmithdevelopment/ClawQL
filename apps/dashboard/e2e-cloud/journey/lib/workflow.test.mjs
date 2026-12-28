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

describe("launch journey CI split", () => {
  it("runs the boot check alone on draft pull requests", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.match(yml, /pull_request:/);
    assert.match(yml, /name: Journey guards/);
    assert.match(yml, /name: Production image boot check/);
    const boot = jobBlock(yml, "boot");
    assert.match(
      boot,
      /^    if: github\.event_name == 'pull_request' && github\.event\.pull_request\.draft$/m
    );
    assert.match(boot, /boot\.sh/);
    assert.doesNotMatch(boot, /run\.mjs/);
  });

  it("runs all of Stage 1 on pull requests that are ready for review, and by hand", async () => {
    const yml = await readFile(workflowPath, "utf8");
    // Without this type, marking a draft ready would not start the full journey.
    assert.match(yml, /^    types: \[opened, synchronize, reopened, ready_for_review\]$/m);
    assert.match(yml, /^  workflow_dispatch:$/m);
    assert.match(yml, /name: Stage 1 production-image journey/);
    const journey = jobBlock(yml, "journey");
    assert.match(
      journey,
      /^    if: github\.event_name == 'workflow_dispatch' \|\| !github\.event\.pull_request\.draft$/m
    );
    assert.match(journey, /CLAWQL_JOURNEY_DOCLING: "1"/);
    assert.match(journey, /run: node apps\/dashboard\/e2e-cloud\/journey\/run\.mjs$/m);
    assert.doesNotMatch(journey, /continue-on-error|BOOT_ONLY|SKIP_BUILD|\|\| true/);
  });

  it("uploads this run's results even when the journey fails, and not the committed ones", async () => {
    const yml = await readFile(workflowPath, "utf8");
    const upload = jobBlock(yml, "journey").split("- name: Upload journey results")[1];
    assert.match(upload, /^        if: always\(\)$/m);
    assert.match(upload, /journey\/results\/stage-1\.json$/m);
    assert.match(upload, /journey\/results\/fakes\/$/m);
    assert.doesNotMatch(upload, /journey\/results\/$/m);
    assert.doesNotMatch(upload, /path:.*stage-1-run/);
  });

  it("uses local sign-in for the full journey, never the hosted project's keys", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.doesNotMatch(jobBlock(yml, "journey"), /secrets\./);
  });

  it("has no schedule trigger until Stage 1 is merged", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.doesNotMatch(yml, /^  schedule:/m);
    assert.doesNotMatch(yml, /cron:/);
  });
});
