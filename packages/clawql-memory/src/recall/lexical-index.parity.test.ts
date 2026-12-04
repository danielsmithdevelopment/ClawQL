import { describe, expect, it, afterEach } from "vitest";
import { buildCorpusIdf, keywordScore } from "./recall.js";
import {
  buildLexicalIndex,
  candidateIndicesForQuery,
  clearAllLexicalIndexCachesForTests,
  deleteLexicalDocs,
  lexicalScoresEqual,
  scoreFullScanOracle,
  scoreLexicalIndex,
  upsertLexicalDocs,
} from "./lexical-index.js";

describe("S1/S2 lexical index score parity", () => {
  afterEach(() => {
    clearAllLexicalIndexCachesForTests();
  });

  it("matches buildCorpusIdf + keywordScore for every path", () => {
    const docs = [
      { path: "Memory/b.md", text: "chainlink network feed oracle docs" },
      { path: "Memory/a.md", text: "GOMAXPROCS cpu limit host core count" },
      { path: "Memory/c.md", text: "chainlink once; also mentions gomaxprocs cpu" },
    ];
    const query = "chainlink gomaxprocs cpu";
    const indexed = scoreLexicalIndex(query, buildLexicalIndex(docs));
    const idf = buildCorpusIdf(docs.map((d) => d.text));
    const oracle = new Map(docs.map((d) => [d.path, keywordScore(query, d.text, idf)]));
    // buildLexicalIndex sorts paths — oracle must use the same IDF corpus (same texts).
    const sortedOracle = scoreFullScanOracle(query, docs);
    expect(lexicalScoresEqual(indexed, sortedOracle)).toBe(true);
    // Unsorted idf over same texts is identical (DF depends on texts, not path order).
    for (const d of docs) {
      expect(indexed.get(d.path)).toBe(oracle.get(d.path));
    }
  });

  it("preserves mid-token substring TF (chain in chainlink)", () => {
    const docs = [{ path: "Memory/x.md", text: "Only chainlink appears here." }];
    const query = "chain";
    const indexed = scoreLexicalIndex(query, buildLexicalIndex(docs));
    const oracle = scoreFullScanOracle(query, docs);
    expect(indexed.get("Memory/x.md")).toBeGreaterThan(0);
    expect(indexed.get("Memory/x.md")).toBe(oracle.get("Memory/x.md"));
  });

  it("trigram candidates stay bit-identical to full-scan oracle on large corpus", () => {
    const docs = Array.from({ length: 400 }, (_, i) => ({
      path: `Memory/note-${String(i).padStart(4, "0")}.md`,
      text:
        i % 53 === 0
          ? `# Note ${i}\n\nrare gomaxprocs cpu needle here\n`
          : `# Note ${i}\n\nchainlink network feed oracle docs filler ${i}\n`,
    }));
    const query = "gomaxprocs chainlink";
    const snap = buildLexicalIndex(docs);
    const indexed = scoreLexicalIndex(query, snap);
    const oracle = scoreFullScanOracle(query, docs);
    expect(lexicalScoresEqual(indexed, oracle)).toBe(true);
    const candidates = candidateIndicesForQuery(query, snap);
    // Candidates must cover every positive-scoring path.
    for (const [path, score] of oracle) {
      if (score > 0) {
        const idx = snap.docs.findIndex((d) => d.path === path);
        expect(candidates.has(idx)).toBe(true);
      }
    }
  });

  it("short query terms (len 2) still match substring TF via scan fallback", () => {
    const docs = [
      { path: "Memory/a.md", text: "The cpu quota is tight." },
      { path: "Memory/b.md", text: "No match here." },
    ];
    const query = "cp";
    const indexed = scoreLexicalIndex(query, buildLexicalIndex(docs));
    const oracle = scoreFullScanOracle(query, docs);
    expect(lexicalScoresEqual(indexed, oracle)).toBe(true);
    expect(indexed.get("Memory/a.md")).toBeGreaterThan(0);
  });

  it("upsert and delete keep parity with full rescan", () => {
    let index = buildLexicalIndex([
      { path: "Memory/keep.md", text: "alpha beta" },
      { path: "Memory/gone.md", text: "secret title needle" },
    ]);
    index = upsertLexicalDocs(index, [{ path: "Memory/new.md", text: "gamma delta" }]);
    index = deleteLexicalDocs(index, ["Memory/gone.md"])!;
    const query = "secret gamma alpha";
    const indexed = scoreLexicalIndex(query, index);
    const oracle = scoreFullScanOracle(query, [...index.docs]);
    expect(lexicalScoresEqual(indexed, oracle)).toBe(true);
    expect(indexed.has("Memory/gone.md")).toBe(false);
  });

  it("upsert dedupes paths and sorts", () => {
    const index = upsertLexicalDocs(null, [
      { path: "Memory/z.md", text: "z" },
      { path: "Memory/a.md", text: "a" },
      { path: "Memory/a.md", text: "a replaced" },
    ]);
    expect(index.docCount).toBe(2);
    expect(index.docs.map((d) => d.path)).toEqual(["Memory/a.md", "Memory/z.md"]);
    expect(index.docs[0]?.text).toBe("a replaced");
    expect(index.trigramPostings.size).toBeGreaterThan(0);
    expect(index.lowers).toHaveLength(2);
  });
});
