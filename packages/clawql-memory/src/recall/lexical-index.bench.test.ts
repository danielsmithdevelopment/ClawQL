/**
 * Absolute-ms benchmark: cold (build IDF from texts) vs warm (score cached snapshot).
 * Run with: npm run test -w clawql-memory -- src/recall/lexical-index.bench.test.ts
 */
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLexicalIndex,
  clearAllLexicalIndexCachesForTests,
  scoreLexicalIndex,
  type LexicalIndexedDoc,
} from "./lexical-index.js";
import { buildCorpusIdf, keywordScore } from "./recall.js";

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

describe("S1 option-1 absolute ms (cold vs warm score)", () => {
  afterEach(() => {
    clearAllLexicalIndexCachesForTests();
  });

  for (const n of [2000, 10_000] as const) {
    it(`N=${n}: warm score beats cold rebuild; logs absolute ms`, () => {
      const docs = makeDocs(n);
      const query = "chainlink gomaxprocs cpu";

      const coldMs = ms(() => {
        const idf = buildCorpusIdf(docs.map((d) => d.text));
        for (const d of docs) keywordScore(query, d.text, idf);
      });

      const snap = buildLexicalIndex(docs);
      // Exclude build from warm path — warm assumes snapshot already resident.
      const warmMs = ms(() => {
        scoreLexicalIndex(query, snap);
      });

      // eslint-disable-next-line no-console
      console.log(
        `[S1-bench] N=${n} cold_rebuild+score=${coldMs.toFixed(1)}ms warm_score=${warmMs.toFixed(1)}ms ratio=${(coldMs / Math.max(warmMs, 0.001)).toFixed(1)}x`
      );

      expect(warmMs).toBeLessThan(coldMs);
      // Parity gate: warm scores match cold oracle on same texts.
      const warmScores = scoreLexicalIndex(query, snap);
      const idf = buildCorpusIdf(docs.map((d) => d.text));
      for (const d of docs) {
        expect(warmScores.get(d.path)).toBe(keywordScore(query, d.text, idf));
      }
    }, 120_000);
  }
});
