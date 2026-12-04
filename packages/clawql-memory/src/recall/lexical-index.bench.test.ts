/**
 * Absolute-ms benchmarks:
 * - scoring-only cold rebuild vs warm trigram score (2k / 10k)
 * - end-to-end memory_recall including walk + per-file stats (500 / 2k / 10k)
 *
 * Run: npm run test -w clawql-memory -- src/recall/lexical-index.bench.test.ts
 */
import { mkdir, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLexicalIndex,
  clearAllLexicalIndexCachesForTests,
  scoreFullScanOracle,
  scoreLexicalIndex,
  type LexicalIndexedDoc,
} from "./lexical-index.js";
import { buildCorpusIdf, keywordScore, runMemoryRecall } from "./recall.js";

function makeDocs(n: number): LexicalIndexedDoc[] {
  const docs: LexicalIndexedDoc[] = [];
  for (let i = 0; i < n; i++) {
    const rare = i % 97 === 0 ? " gomaxprocs cpu" : "";
    docs.push({
      path: `Memory/note-${String(i).padStart(5, "0")}.md`,
      text: `# Note ${i}\n\nchainlink network feed oracle docs${rare}. `.repeat(12),
    });
  }
  return docs;
}

function ms(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

async function msAsync(fn: () => Promise<void>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

describe("S1 option-2 absolute ms (cold vs warm trigram score)", () => {
  afterEach(() => {
    clearAllLexicalIndexCachesForTests();
  });

  for (const n of [2000, 10_000] as const) {
    it(`N=${n}: warm trigram score beats cold rebuild; logs absolute ms`, () => {
      const docs = makeDocs(n);
      const query = "chainlink gomaxprocs cpu";

      const coldMs = ms(() => {
        const idf = buildCorpusIdf(docs.map((d) => d.text));
        for (const d of docs) keywordScore(query, d.text, idf);
      });

      const snap = buildLexicalIndex(docs);
      const warmMs = ms(() => {
        scoreLexicalIndex(query, snap);
      });

      console.log(
        `[S2-bench] N=${n} cold_rebuild+score=${coldMs.toFixed(1)}ms warm_trigram_score=${warmMs.toFixed(1)}ms ratio=${(coldMs / Math.max(warmMs, 0.001)).toFixed(1)}x`
      );

      expect(warmMs).toBeLessThan(coldMs);
      const warmScores = scoreLexicalIndex(query, snap);
      const oracle = scoreFullScanOracle(query, docs);
      for (const d of docs) {
        expect(warmScores.get(d.path)).toBe(oracle.get(d.path));
      }
    }, 120_000);
  }
});

describe("S1 option-2 e2e memory_recall ms (walk + stats + trigram score)", () => {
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

  for (const n of [500, 2000, 10_000] as const) {
    it(`N=${n}: e2e cold vs warm memory_recall`, async () => {
      const vault = await mkdtemp(join(tmpdir(), `clawql-lex-e2e-${n}-`));
      await mkdir(join(vault, "Memory"), { recursive: true });
      for (let i = 0; i < n; i++) {
        const rare = i % 97 === 0 ? " gomaxprocs cpu" : "";
        await writeFile(
          join(vault, "Memory", `note-${String(i).padStart(5, "0")}.md`),
          `---\ntype: context\n---\n# Note ${i}\n\nchainlink network feed oracle docs${rare}.\n`
        );
      }

      stash("CLAWQL_OBSIDIAN_VAULT_PATH");
      stash("CLAWQL_VECTOR_BACKEND");
      stash("CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY");
      stash("CLAWQL_MEMORY_DB");
      stash("CLAWQL_MEMORY_RECALL_MAX_FILES");
      process.env.CLAWQL_OBSIDIAN_VAULT_PATH = vault;
      process.env.CLAWQL_VECTOR_BACKEND = "none";
      process.env.CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY = "1";
      process.env.CLAWQL_MEMORY_DB = "0";
      // Uncapped default; explicit 0 documents option-2/C7 behavior.
      process.env.CLAWQL_MEMORY_RECALL_MAX_FILES = "0";

      const query = {
        query: "chainlink gomaxprocs cpu",
        sources: ["vault"] as Array<"vault">,
        limit: 5,
      };

      const coldMs = await msAsync(async () => {
        const r = await runMemoryRecall(query);
        expect(r.ok).toBe(true);
      });

      const warmMs = await msAsync(async () => {
        const r = await runMemoryRecall(query);
        expect(r.ok).toBe(true);
        expect(r.sourceNotes?.vault).toBe("lexical warm cache hit (S1 option 1)");
      });

      console.log(
        `[S2-e2e] N=${n} cold_recall=${coldMs.toFixed(1)}ms warm_recall=${warmMs.toFixed(1)}ms ratio=${(coldMs / Math.max(warmMs, 0.001)).toFixed(1)}x`
      );
      expect(warmMs).toBeLessThan(coldMs);
    }, 300_000);
  }
});
