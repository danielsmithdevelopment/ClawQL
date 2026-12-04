import { mkdir, unlink, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMemoryIngest } from "../ingest/ingest.js";
import { runMemoryRecall } from "./recall.js";
import {
  buildLexicalIndex,
  bumpLexicalVaultGeneration,
  clearAllLexicalIndexCachesForTests,
  getValidLexicalCache,
  putLexicalCache,
  scoreLexicalIndex,
} from "./lexical-index.js";

describe("S1 option-1 lexical warm cache", () => {
  const saved: Record<string, string | undefined> = {};

  afterEach(() => {
    clearAllLexicalIndexCachesForTests();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function stash(key: string): void {
    saved[key] = process.env[key];
  }

  it("put then getValid hits until generation bump", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-cache-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    await writeFile(join(vault, "Memory", "a.md"), "alpha beta gamma");
    await writeFile(join(vault, "Memory", "b.md"), "delta epsilon");
    const paths = ["Memory/a.md", "Memory/b.md"];
    const snap = buildLexicalIndex([
      { path: "Memory/a.md", text: "alpha beta gamma" },
      { path: "Memory/b.md", text: "delta epsilon" },
    ]);
    await putLexicalCache(vault, snap, paths);
    const hit = await getValidLexicalCache(vault, paths);
    expect(hit?.docCount).toBe(2);
    expect(scoreLexicalIndex("alpha", hit!).get("Memory/a.md")).toBeGreaterThan(0);

    bumpLexicalVaultGeneration(vault);
    expect(await getValidLexicalCache(vault, paths)).toBeUndefined();
  });

  it("does not write-only: absent until put", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-empty-"));
    await mkdir(join(vault, "Memory"), { recursive: true });
    expect(await getValidLexicalCache(vault, [])).toBeUndefined();
  });

  it("external in-place edit in a subfolder misses cache and recall shows new text", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-edit-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_DB");
    stash("CLAWQL_MEMORY_INDEX_PAGE");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_DB = "0";
    delete process.env.CLAWQL_MEMORY_INDEX_PAGE;

    await mkdir(join(vault, "Memory", "notes"), { recursive: true });
    const rel = "Memory/notes/edit-me.md";
    await writeFile(
      join(vault, rel),
      "---\ntype: context\n---\n# Edit Me\n\nold unique token ALPHA_OLD\n"
    );

    const cold = await runMemoryRecall({
      query: "ALPHA_OLD",
      sources: ["vault"],
      limit: 5,
    });
    expect(cold.ok).toBe(true);
    expect(cold.results?.some((r) => r.snippet.includes("ALPHA_OLD"))).toBe(true);

    // In-place edit (Obsidian-style): same path, no create/delete — directory mtime unchanged.
    await writeFile(
      join(vault, rel),
      "---\ntype: context\n---\n# Edit Me\n\nnew unique token BETA_NEW\n"
    );

    const warm = await runMemoryRecall({
      query: "BETA_NEW",
      sources: ["vault"],
      limit: 5,
    });
    expect(warm.ok).toBe(true);
    expect(warm.results?.some((r) => r.snippet.includes("BETA_NEW"))).toBe(true);
    expect(warm.results?.some((r) => r.snippet.includes("ALPHA_OLD"))).toBe(false);
    expect(warm.sourceNotes?.vault).not.toBe("lexical warm cache hit (S1 option 1)");
  });

  it("erase from another process with memory.db sync off drops the note", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-erase-"));
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_DB");
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_DB = "0";
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";

    const keep = await runMemoryIngest({
      title: "Keep Note",
      folder: "eng",
      insights: "keep unique KEEP_TOKEN",
      type: "context",
    });
    const gone = await runMemoryIngest({
      title: "Gone Note",
      folder: "eng",
      insights: "erase unique GONE_TOKEN",
      type: "context",
    });
    expect(keep.ok && gone.ok).toBe(true);
    const gonePath = gone.path!;

    const before = await runMemoryRecall({
      query: "GONE_TOKEN",
      sources: ["vault"],
      limit: 5,
    });
    expect(before.results?.some((r) => r.path === gonePath)).toBe(true);

    // Simulate another process erase: unlink without bumping this process's generation.
    await unlink(join(vault, gonePath));

    const after = await runMemoryRecall({
      query: "GONE_TOKEN KEEP_TOKEN",
      sources: ["vault"],
      limit: 10,
    });
    expect(after.ok).toBe(true);
    expect(after.results?.some((r) => r.path === gonePath)).toBe(false);
    expect(after.results?.some((r) => r.snippet.includes("GONE_TOKEN"))).toBe(false);
  });
});
