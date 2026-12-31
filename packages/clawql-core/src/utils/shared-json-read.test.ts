import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  jsonObjectFileReadCountForTests,
  resetJsonObjectFileReadCountForTests,
  writeJsonObjectFileAtomic,
} from "./atomic-json-file.js";
import { readJsonObjectFileShared } from "./shared-json-read.js";

describe("readJsonObjectFileShared", () => {
  const env: NodeJS.ProcessEnv = {};
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "clawql-shared-read-"));
    path = join(dir, "keys.json");
    await writeJsonObjectFileAtomic(path, { version: 1 });
    resetJsonObjectFileReadCountForTests();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("reads twice for any number of callers at the same time", async () => {
    const reads = Array.from({ length: 1_000 }, () => readJsonObjectFileShared(path, env));
    expect(new Set((await Promise.all(reads)).map((body) => body?.version))).toEqual(new Set([1]));
    expect(jsonObjectFileReadCountForTests()).toBe(2);
  });

  it("sees a change that was saved before the call, also while an older read runs", async () => {
    for (let version = 2; version < 30; version += 1) {
      const older = readJsonObjectFileShared(path, env);
      await writeJsonObjectFileAtomic(path, { version });
      expect((await readJsonObjectFileShared(path, env))?.version).toBe(version);
      await older;
    }
  });

  it("passes an error to every caller and recovers", async () => {
    await writeJsonObjectFileAtomic(path, []);
    const results = await Promise.allSettled(
      [1, 2, 3].map(() => readJsonObjectFileShared(path, env))
    );
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    await writeJsonObjectFileAtomic(path, { version: 5 });
    expect((await readJsonObjectFileShared(path, env))?.version).toBe(5);
    expect(await readJsonObjectFileShared(join(dir, "missing.json"), env)).toBeNull();
  });
});
