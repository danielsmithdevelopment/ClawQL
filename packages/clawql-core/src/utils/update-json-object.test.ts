import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readJsonObjectFile, updateJsonObject } from "./atomic-json-file.js";

describe("updateJsonObject", () => {
  it("reads, changes, and writes under one lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-update-json-"));
    const path = join(dir, "store.json");
    await updateJsonObject(path, () => ({ n: 1 }));
    await updateJsonObject(path, (current) => ({ n: Number(current?.n ?? 0) + 1 }));
    expect(await readJsonObjectFile(path)).toEqual({ n: 2 });
  });

  it("serializes concurrent changes so neither write is lost", async () => {
    const dir = await mkdtemp(join(tmpdir(), "clawql-update-json-race-"));
    const path = join(dir, "store.json");
    await updateJsonObject(path, () => ({ n: 0 }));
    await Promise.all(
      Array.from({ length: 20 }, () =>
        updateJsonObject(path, (current) => ({ n: Number(current?.n ?? 0) + 1 }))
      )
    );
    expect(await readJsonObjectFile(path)).toEqual({ n: 20 });
  });
});
