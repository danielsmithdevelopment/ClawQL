# Memory recall — lexical index (S1 option 2)

Archived measurements for trigram candidate selection plus exact `keywordScore`,
from `packages/clawql-memory/src/recall/lexical-index.bench.test.ts` as reported
on [PR #1611](https://github.com/danielsmithdevelopment/ClawQL/pull/1611).

`results.json` is **measured evidence**. It is the record cited by
`docs/design/clawql-optimization-review-index.md`. A later re-run is optional
and does not replace this file: absolute milliseconds move with the host; the
review cites **about 4.3×** end-to-end `memory_recall` at 10,000 notes
(1314 ms cold → 308 ms warm).

## What was timed

| Arm     | Cold                                                   | Warm                                            |
| ------- | ------------------------------------------------------ | ----------------------------------------------- |
| `score` | `buildCorpusIdf` + `keywordScore` on every doc         | `scoreLexicalIndex` on a built trigram snapshot |
| `e2e`   | first `runMemoryRecall` (walk, `stat`, build snapshot) | second `runMemoryRecall` (lexical warm cache)   |

Query: `chainlink gomaxprocs cpu`. Vault notes are one short markdown file each.
End-to-end env: `CLAWQL_VECTOR_BACKEND=none`, `CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY=1`,
`CLAWQL_MEMORY_DB=0`, `CLAWQL_MEMORY_RECALL_MAX_FILES=0` (uncapped, sorted listing).

The review index rounds the score step to 42→7 ms at 2,000 notes and 81→31 ms
at 10,000. `results.json` keeps the #1611 sample milliseconds (42.4→6.6 and
80.7→30.7).

## Optional re-run

```bash
npm run test -w clawql-memory -- src/recall/lexical-index.bench.test.ts
```

Console lines are tagged `[S2-bench]` (score) and `[S2-e2e]` (end-to-end).
The test asserts `warmMs < coldMs` and score parity with the full-scan oracle.
It does not rewrite `results.json`.

A separate hot-path sample (small temp vault, warm `runMemoryRecall` only)
lives in `scripts/benchmarks/hotpath-micro.mts` as `runMemoryRecall_warm_small_vault`.
That case is a latency probe, not the 10,000-note board.

## Confirmation re-run (2026-12-08)

The harness still passes (`5` tests). On this host the 10,000-note end-to-end
sample was 957 ms cold → 218 ms warm (**about 4.4×**). Absolute milliseconds
differ from #1611; this run does not replace `results.json`.
