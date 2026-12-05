# ClawQL optimization review: speed, deletion, property tests, invariants

**Scope:** read-only review of `main` at `bb9dee0ba` (2026-12-03), after #1604/#1605. #1606 has since merged.

**Cursor pickup order (authoritative):**

1. **C1 + C2** — reserved source ids, registry-based first-party IFC, Lean family rule, wider differential pool, claims-ledger note.
2. **C6** — erase scrub `log.md` / `index.md` (or `pathId`), store-enumeration property + TLA+.
3. **fast-check + P2 / C3 / C4** — reject non-plain objects and malformed strings at WORM append.
4. **S1 + S2** — persistent `memory_recall` lexical index + differential gate (removes 2k cap / C7).
5. **D1** — providers artifact (derived GraphQL out of git, then pinned package) + S4 cold start.
6. **P1, P3–P13** — property suites by bug class.
7. **D2 / D3** — Astro cutover; drop Next docs + committed mirrors.
8. **D4** — small deletions (training stubs, k8s-operator draft).

## Counterexamples (priority)

| Id  | Severity             | Issue                                                       |
| --- | -------------------- | ----------------------------------------------------------- |
| C1  | high                 | IFC label squatting via source names (`clawql-*`, `public`) |
| C6  | high (erase claim)   | Erase leaves titles/paths in `log.md` / `index.md`          |
| C2  | high (claims ledger) | Lean IFC model lacked first-party family rule               |
| C7  | medium               | Recall >2k notes depends on filesystem readdir order        |
| C3  | medium latent        | WORM seals collapse `Date`/`Error`/`Map` to `{}`            |
| C4  | low                  | Lone surrogates collide with U+FFFD in seals                |
| C5  | info                 | `-0` sealed as integer 0; comment vs Node CBOR              |

## Speed headline

`memory_recall` re-reads up to 2,000 notes and rebuilds IDF every query. Simulation: ~950× with a persistent postings index and identical scores. Acceptance: indexed scores equal full-scan scores.

## Delete headline

`providers/` is ~69% of repo lines; ship as digest-pinned artifact. Runtime already lean.

## Property tests

No `fast-check` yet. ~383 runtime fix commits → 13 classes (P1–P13). Add fast-check (or Effect FastCheck), shrink, seed logging.

Full narrative, specs, and measurement plans: see the optimization review authored 2026-12-03 (this file is the Cursor-facing index; expand sections in follow-up PRs as each item lands).

## Status

- [x] C1 + C2 — `cursor/ifc-source-naming-9608` / #1607
- [x] C6 — erase scrubs OKF `log.md` + rebuilds `index.md` (`cursor/memory-erase-scrub-9608`)
- [x] P2 / C3 / C4 / C5 / C8 + fast-check — #1613
- [x] CC1 — native write park — #1614
- [x] S1 option 1 — warm lexical cache + walk fingerprint (`cursor/memory-recall-lexical-index-9608` / #1610)
- [x] S1 option 2 / C7 — trigram candidates + uncapped sorted vault listing (`cursor/memory-recall-trigram-c7-9608` / #1611)
- [x] S2 lexical + catalog/`memory.db` incremental ingest — #1612 / #1615
- [x] D4 — delete unused training method stubs + `clawql-k8s-operator` draft
- [x] D1 (partial) — derived GraphQL/`introspection.json` out of git; `clawql-providers` digest lock + verify; S4 cold-start board (`cursor/d1-graphql-digest-pin-9608`). Full `providers/` extract-from-git still open.
- [x] P1 concurrent append (`concurrent-append.property.test.ts`, #1621)
- [x] P3 atomic consume + redrive (`atomic-consume.property.test.ts`, #1622)
- [x] P4 payment idempotency (`payment-idempotency.property.test.ts`, #1623)
- [ ] P5–P13 property suites
