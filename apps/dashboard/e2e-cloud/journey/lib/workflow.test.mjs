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
  it("runs only guards and boot on pull requests", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.match(yml, /pull_request:/);
    assert.match(yml, /name: Journey guards/);
    assert.match(yml, /name: Production image boot check/);
    const boot = jobBlock(yml, "boot");
    const journey = jobBlock(yml, "journey");
    assert.match(boot, /if: github.event_name == 'pull_request'/);
    assert.match(boot, /boot\.sh/);
    assert.doesNotMatch(boot, /run\.mjs/);
    assert.doesNotMatch(journey, /github.event_name == 'pull_request'/);
  });

  it("keeps the full journey off pull requests and has no schedule trigger until Stage 1", async () => {
    const yml = await readFile(workflowPath, "utf8");
    assert.doesNotMatch(yml, /^  schedule:/m);
    assert.doesNotMatch(yml, /cron:/);
    assert.match(yml, /name: Stage 1 production-image journey/);
    const journey = jobBlock(yml, "journey");
    assert.match(journey, /github.event_name == 'workflow_dispatch'/);
    assert.match(journey, /run: node apps\/dashboard\/e2e-cloud\/journey\/run\.mjs/);
    const boot = jobBlock(yml, "boot");
    assert.doesNotMatch(boot, /run: node apps\/dashboard\/e2e-cloud\/journey\/run\.mjs/);
  });
});
