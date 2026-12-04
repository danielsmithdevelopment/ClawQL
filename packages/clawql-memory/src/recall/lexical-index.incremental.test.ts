/**
 * Incremental ingest/erase should keep the warm lexical snapshot so the next
 * recall does not cold-decrypt the whole vault.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runMemoryIngest } from "../ingest/ingest.js";
import { runMemoryErase } from "../erase/erase.js";
import { runMemoryRecall } from "./recall.js";
import { clearAllLexicalIndexCachesForTests, getLexicalVaultGeneration } from "./lexical-index.js";

describe("S2 incremental lexical warm cache on ingest/erase", () => {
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

  function envForVault(vault: string): void {
    stash("CLAWQL_OBSIDIAN_VAULT_PATH");
    stash("CLAWQL_VECTOR_BACKEND");
    stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
    stash("CLAWQL_MEMORY_DB");
    stash("CLAWQL_MEMORY_RECALL_MAX_FILES");
    stash("CLAWQL_MEMORY_INDEX_PAGE");
    stash("CLAWQL_MEMORY_OKF_INDEX");
    stash("CLAWQL_MEMORY_OKF_LOG");
    process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
    process.env.CLAWQL_VECTOR_BACKEND = "none";
    process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
    process.env.CLAWQL_MEMORY_DB = "0";
    process.env.CLAWQL_MEMORY_RECALL_MAX_FILES = "0";
    process.env.CLAWQL_MEMORY_INDEX_PAGE = "1";
    process.env.CLAWQL_MEMORY_OKF_INDEX = "1";
    process.env.CLAWQL_MEMORY_OKF_LOG = "1";
  }

  it("ingest after warm recall stays warm, returns the new note, and surfaces index.md", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-incr-"));
    envForVault(vault);
    await mkdir(join(vault, "Memory"), { recursive: true });
    await writeFile(
      join(vault, "Memory", "seed.md"),
      "---\ntype: context\n---\n# Seed\n\nseed unique ALPHA_SEED\n"
    );

    const cold = await runMemoryRecall({
      query: "ALPHA_SEED",
      sources: ["vault"],
      limit: 5,
    });
    expect(cold.ok).toBe(true);
    const genAfterCold = getLexicalVaultGeneration(vault);

    const ingest = await runMemoryIngest({
      title: "Incremental Note",
      insights: "brand new unique BETA_INCR token",
      type: "context",
    });
    expect(ingest.ok).toBe(true);
    expect(ingest.path).toBeTruthy();
    expect(getLexicalVaultGeneration(vault)).toBeGreaterThan(genAfterCold);

    const after = await runMemoryRecall({
      query: "BETA_INCR",
      sources: ["vault"],
      limit: 5,
    });
    expect(after.ok).toBe(true);
    // New note body must be returned, not merely "cache stayed warm".
    expect(after.results?.some((r) => r.path === ingest.path)).toBe(true);
    expect(after.results?.some((r) => r.snippet.includes("BETA_INCR"))).toBe(true);
    expect(after.sourceNotes?.vault).toBe("lexical warm cache hit (S1 option 1)");

    // EE1 / catalog: index.md was read back from disk into the warm snapshot.
    const indexWarm = await runMemoryRecall({
      query: "Incremental Note",
      sources: ["vault"],
      limit: 10,
    });
    expect(indexWarm.ok).toBe(true);
    expect(indexWarm.sourceNotes?.vault).toBe("lexical warm cache hit (S1 option 1)");
    expect(
      indexWarm.results?.some(
        (r) =>
          (r.path === "Memory/index.md" || r.path.endsWith("/index.md")) &&
          r.snippet.includes("Incremental Note")
      )
    ).toBe(true);
  }, 60_000);

  it("erase after warm recall stays warm and drops the note", async () => {
    const vault = await mkdtemp(join(tmpdir(), "clawql-lex-erase-incr-"));
    envForVault(vault);
    stash("CLAWQL_MEMORY_CRYPTO_SHRED");
    process.env.CLAWQL_MEMORY_CRYPTO_SHRED = "0";

    const keep = await runMemoryIngest({
      title: "Keep Warm",
      insights: "keep unique KEEP_INCR",
      type: "context",
    });
    const gone = await runMemoryIngest({
      title: "Gone Warm",
      insights: "erase unique GONE_INCR",
      type: "context",
    });
    expect(keep.ok && gone.ok).toBe(true);

    const before = await runMemoryRecall({
      query: "GONE_INCR KEEP_INCR",
      sources: ["vault"],
      limit: 10,
    });
    expect(before.results?.some((r) => r.snippet.includes("GONE_INCR"))).toBe(true);

    // Second recall warms the cache if first was cold.
    const warm = await runMemoryRecall({
      query: "KEEP_INCR",
      sources: ["vault"],
      limit: 5,
    });
    expect(warm.sourceNotes?.vault).toBe("lexical warm cache hit (S1 option 1)");

    const erased = await runMemoryErase({ path: gone.path! });
    expect(erased.ok).toBe(true);

    const after = await runMemoryRecall({
      query: "GONE_INCR KEEP_INCR",
      sources: ["vault"],
      limit: 10,
    });
    expect(after.ok).toBe(true);
    expect(after.results?.some((r) => r.snippet.includes("GONE_INCR"))).toBe(false);
    expect(after.results?.some((r) => r.snippet.includes("KEEP_INCR"))).toBe(true);
    expect(after.sourceNotes?.vault).toBe("lexical warm cache hit (S1 option 1)");
  }, 60_000);
});
