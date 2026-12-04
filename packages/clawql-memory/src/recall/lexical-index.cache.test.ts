import { mkdir, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLexicalIndex,
  bumpLexicalVaultGeneration,
  clearAllLexicalIndexCachesForTests,
  getValidLexicalCache,
  putLexicalCache,
  scoreLexicalIndex,
} from "./lexical-index.js";

describe("S1 option-1 lexical warm cache", () => {
  afterEach(() => {
    clearAllLexicalIndexCachesForTests();
  });

  it("put then getValid hits until generation bump", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-cache-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    await writeFile(join(vault, "Memory", ".keep"), "");
    const snap = buildLexicalIndex([
      { path: "Memory/a.md", text: "alpha beta gamma" },
      { path: "Memory/b.md", text: "delta epsilon" },
    ]);
    await putLexicalCache(vault, snap);
    const hit = await getValidLexicalCache(vault);
    expect(hit?.docCount).toBe(2);
    expect(scoreLexicalIndex("alpha", hit!).get("Memory/a.md")).toBeGreaterThan(0);

    bumpLexicalVaultGeneration(vault);
    expect(await getValidLexicalCache(vault)).toBeUndefined();
  });

  it("does not write-only: absent until put", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-empty-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    expect(await getValidLexicalCache(vault)).toBeUndefined();
  });
});
