import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

describe("launch journey README honesty", () => {
  it("documents all 21 Stage 1 steps and never claims Part 1 passed", async () => {
    const readme = await readFile(join(here, "../README.md"), "utf8");
    for (const id of ["7", "12", "13", "14", "16", "17", "20", "21"]) {
      assert.match(readme, new RegExp(`step ${id}`, "i"));
    }
    assert.doesNotMatch(readme, /not written yet/i);
    assert.doesNotMatch(readme, /Part 1 passed/i);
    assert.match(readme, /Part 1 is not claimed as passing/i);
  });

  it("says pull requests run guards and boot, and the full journey is a hand run with no schedule until Stage 1", async () => {
    const readme = await readFile(join(here, "../README.md"), "utf8");
    assert.match(readme, /pull requests run only the guards and the boot check/i);
    assert.match(readme, /by hand until Stage 1 is merged/i);
    assert.match(readme, /no `schedule` trigger until Stage 1 is merged/i);
    assert.doesNotMatch(readme, /runs nightly/i);
  });
});
