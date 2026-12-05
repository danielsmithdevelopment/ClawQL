# Optimization campaign — implicit invariants

Companion to the search-index / dead-tree prune work. Formal TLA+/Lean models remain under [`formal/`](../../formal/README.md); these are **runtime** invariants locked by tests. Status labels follow the claims ledger: **Tested on the wire**, **Tested in-process**, **Modeled**, **Render-checked**, **Documented** — not “Proved” unless a Lean/Verus proof exists.

| Invariant                                                                                                             | Status                                                                      | Evidence                                                    |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| MCP `search` FULL_SCAN ranking ≡ naive weighted scorer                                                                | **Tested in-process** (property, 200 catalogs)                              | `packages/clawql-api/src/spec/spec-search.property.test.ts` |
| Default search: scores non-increasing; `\|hits\| ≤ limit`                                                             | **Tested in-process** (property, 50 trials)                                 | same                                                        |
| Short inverted result → full-scan fallback finds mid-token substrings                                                 | **Tested in-process**                                                       | same (`micro` inside `foomicroservicebar`)                  |
| Catalog meta: `matched ≤ total`; `partial` iff `matched < total`                                                      | **Tested in-process** (property, 100 trials)                                | same                                                        |
| `tokenize` drops single-char tokens                                                                                   | **Documented** (intentional)                                                | same                                                        |
| `encodeCanonicalCbor` never map-header-only for non-empty maps                                                        | **Tested in-process** (property, Bun collapse regression)                   | `packages/clawql-audit/src/serialization.property.test.ts`  |
| CBOR map key insertion order irrelevant; distinct ids → distinct hashes                                               | **Tested in-process** (property)                                            | same                                                        |
| Home-sync rejects `..`, absolutes, null bytes, excluded secret prefixes                                               | **Tested in-process** (property)                                            | `src/home-sync/sync-path-safety.property.test.ts`           |
| Vault walk skip default off; skip only when catalog and `memory.db` agree (not a completeness proof)                  | **Tested in-process** (property)                                            | `walk-skip.property.test.ts`, `index-survey.test.ts`        |
| `mergeManifestFiles` keeps remote-only paths unless tombstoned; local wins on overlap                                 | **Tested in-process** (property, 200 trials)                                | `src/home-sync/merge-manifest.property.test.ts`             |
| Sync collect reuses sha256 iff local inode+size+mtimeNs+ctimeMs match (never remote manifest); `.clawql/` never syncs | **Tested in-process** (property + integration)                              | `collect-hash.*.test.ts`, `sync-path-safety*.test.ts`       |
| Concurrent home-sync pushers: conditional manifest put + re-fetch merge loses no home's keys (P9)                     | **Tested in-process** (fast-check + named race)                             | `src/home-sync/concurrent-push.property.test.ts`            |
| Push manifest records local hash only for uploaded/in-sync paths; conflicts keep remote (bytes match hash) (P9)       | **Tested in-process** (property + unit)                                     | `concurrent-push.property.test.ts`, `home-sync.test.ts`     |
| Same-path concurrent upload: conditional byte put; final manifest sha256 ≡ SHA of bucket bytes (P9)                   | **Tested in-process** (fc.scheduler)                                        | `concurrent-push.property.test.ts`                          |
| Approval policy ≡ Lean oracle                                                                                         | **Tested in-process** (differential vs Lean model; not a Lean proof itself) | `approval-policy.differential.test.ts` + `formal/lean/`     |
| Information-flow lemmas in Lean                                                                                       | **Proved** (Lean, no-sorry)                                                 | `formal/lean/InformationFlow.lean`                          |
| WORM append at-most-once / mandate crash → `outcome_unknown`                                                          | **Modeled** (TLA+)                                                          | `formal/tla/mandate/`                                       |

## Perf notes (measured absolute timings)

`scripts/benchmarks/search-index-micro.mts` on synthetic catalogs (warm). Absolute times matter: at N≈9k a few ms is already below a typical network RTT.

| N    | Query                     | Naive    | Inverted-only     | Default (fallback) |
| ---- | ------------------------- | -------- | ----------------- | ------------------ |
| 9000 | `xyzzyunlikely` (miss)    | ~5.6 ms  | ~0.007 ms (~857×) | ~0.87 ms (~6.5×)   |
| 9000 | `spanner`                 | ~6.2 ms  | ~0.68 ms (~9×)    | ~0.61 ms (~10×)    |
| 9000 | `spanner instance delete` | ~15.3 ms | ~4.6 ms (~3×)     | ~4.5 ms (~3×)      |

Default falls back to full prep scan when inverted returns fewer than `limit` hits, so the miss-query 857× ceiling is not the agent-visible path for empty inverted sets. Prefer absolute ms when citing wins.

### Pass 2 (sync + memory.db)

| Microbench                                    | Setup              | Result                                                              |
| --------------------------------------------- | ------------------ | ------------------------------------------------------------------- |
| `scripts/benchmarks/sync-collect-micro.mts`   | N=400 Memory notes | cold ~36 ms → warm local cache ~10 ms (~3.5×); `ALWAYS_HASH` ~32 ms |
| `scripts/benchmarks/memory-db-skip-micro.mts` | N=80, keyword-only | cold ~1.0 ms → warm unchanged ~0.02 ms (~66×; skips `db.export`)    |

`memory.db` skips chunk rewrite / `db.export()` when every document's `body_sha256` already matches. Team sync keeps a **local-only** hash cache under `.clawql/` (inode + size + mtimeNs + ctimeMs); it never trusts the remote manifest for content hashing.
