# Optimization campaign — implicit invariants (proved or counterexampled)

Companion to the search-index / dead-tree prune work. Formal TLA+/Lean models remain under [`formal/`](../../formal/README.md); these are **runtime** invariants locked by property tests.

| Invariant                                                               | Status                                         | Evidence                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP `search` FULL_SCAN ranking ≡ naive weighted scorer                  | **Proved** (differential, 200 random catalogs) | `packages/clawql-api/src/spec/spec-search.property.test.ts`                                                                                                               |
| Default inverted search: scores non-increasing; `\|hits\| ≤ limit`      | **Proved**                                     | same                                                                                                                                                                      |
| Catalog meta: `matched ≤ total`; `partial` iff `matched < total`        | **Proved**                                     | same                                                                                                                                                                      |
| `tokenize` drops single-char tokens                                     | **Documented** (intentional)                   | same + COUNTEREXAMPLE for query `"a"`                                                                                                                                     |
| Mid-token / non-prefix substring may miss under inverted default        | **Counterexample**                             | query `"micro"` needs `CLAWQL_SEARCH_FULL_SCAN=1` when only `microservice` exists as a token _and_ the term is not a prefix… (prefix expansion covers `widget`→`widgets`) |
| `encodeCanonicalCbor` never map-header-only for non-empty maps          | **Proved** (Bun collapse regression)           | `packages/clawql-audit/src/serialization.property.test.ts`                                                                                                                |
| CBOR map key insertion order irrelevant; distinct ids → distinct hashes | **Proved**                                     | same                                                                                                                                                                      |
| Home-sync rejects `..`, absolutes, null bytes, excluded secret prefixes | **Proved**                                     | `src/home-sync/sync-path-safety.property.test.ts`                                                                                                                         |
| Approval policy ≡ Lean oracle                                           | **Proved** (pre-existing)                      | `approval-policy.differential.test.ts` + `formal/lean/`                                                                                                                   |
| WORM append at-most-once / mandate crash → `outcome_unknown`            | **Modeled** (TLA+)                             | `formal/tla/mandate/`                                                                                                                                                     |

## Perf notes (measured)

`scripts/benchmarks/search-index-micro.mts` on synthetic catalogs (warm indexed vs naive re-tokenize scan):

- Miss / ultra-selective query (`xyzzyunlikely`, N=9000): **~1475×**
- Selective hit (`spanner`, N=9000): **~10×**
- Multi-term common (`spanner instance delete`, N=9000): **~4×**

Not a universal 100× on every query — scoring cost grows with candidate cardinality. SQLite FTS remains a follow-up for all-providers (~9k real ops) if needed.
