# ClawQL optimization review: speed, deletion, property tests, invariants

**Scope:** a read-only review of `main` at `bb9dee0ba` (2026-12-03), after #1604 and #1605. This file is the index for Cursor. The full narrative, specs and measurement plans are in the original review.

**Status as of 2026-12-06 (docs hostname cutover + #1664):**

- **Landed:** the IFC, erase, WORM-seal, CC1, recall-speed and ingest-speed (S2) tracks, the D4 deletions, D1 step 1 with the digest lock and S4 bench (#1619), **P1–P14** (#1621–#1634), D2 cutover prep (#1635), D1 step 2a pack artifact (#1636), D1 hardening (#1637), the **#1629–#1639 review follow-ups** (#1638–#1659), **MEMORY_EDITED** erasable-safe WORM (#1661), **D1 step 2b consumer path** (#1662), **D2 Pages preview** (#1663), **pre-flip edge nits** (#1664), and **docs.clawql.com → Astro Pages** via `clawql-docs-pages-proxy` (native Pages CNAME needs Zone DNS Edit).
- **Next:** D3 (stop Astro reading `apps/docs`, then delete Next docs from the repo; keep the OpenNext Worker deployed for rollback until Astro has been live a while). Optionally replace the proxy with `ensure-docs-clawql-pages-domain.sh` once DNS Edit exists. Small follow-ups still hold the npm-release cutover, D1 git delete, stage nits, and #1661 migrate nits.
- **Id note:** `docs/security/claims-ledger.md` uses its own ids C1–C19 for _claims_. For example, ledger C6 is "tokens verified", while review C6 is the erase leftovers. When this review's items appear in ledger text or PR titles, call them **CX1–CX8**. The ids below are unchanged so they still match the original review.

## Cursor pickup order (authoritative, remaining only)

1. **D3 (hostname already on Astro Pages):** stop Astro build reading from `apps/docs`; then delete `apps/docs` from the repo. Keep OpenNext Worker `clawql-docs` deployed for rollback. Production uses `clawql-docs-pages-proxy` until a native Pages domain CNAME is possible (`ensure-docs-clawql-pages-domain.sh`).
2. **Small follow-ups:**
   - **npm-release bundle (before next clawql-mcp release):** drop `"providers"` from clawql-mcp `files`; bump `clawql-providers` and its pin together; make the step-4 walk-up refuse `node_modules` or require the lock check; add the pack-tarball assert in CI.
   - **stage-script nits:** `prepack` only; prefer `PACK`; delete the staged tree when the check fails.
   - **D1 git delete:** once the npm release has shipped, remove locked OpenAPI/Discovery from git; keep `providers/**/*.md`.
   - **from #1661:** a deterministic migrate race test, and migrate skipping notes that are already encrypted.
   - [x] C6 model: TLA+ `MemoryErase` in `formal/tla/deletion/` + `memoryTitleRecoverableFromStores` property (#1639).
   - [x] CX6 follow-up: strengthen title probe (per-store before asserts, raw `.db`/`-wal` + `_INDEX_*`); move helper to `src/testing/`; erase re-syncs catalog into memory.db + VACUUM (#1643). This found a real bug: scrubbed `log.md` left titled chunks in `memory.db`.
   - [x] CX6 follow-up 2: resync via `CLAWQL_MEMORY_RECALL_SCAN_ROOT` helpers; ontology seed + `secure_delete`/`VACUUM` on ontology erase (#1646).
   - [x] CX6 follow-up 3: ontology deletes persist before `VACUUM`; a failed `VACUUM` reports incomplete without discarding rows; `provider-index.ts` uses the shared scan-root helpers (#1649).
   - Recall bench evidence: commit the 10,000-note e2e numbers under `docs/benchmarks/`, and add a recall case to `scripts/benchmarks/hotpath-micro.mts`.
   - Ledger ids: rename the review items to CX1–CX8 wherever they appear in ledger text.
   - C1 operator-path residual (optional): labels from `CLAWQL_SPEC_PATHS` come from the spec file's parent directory (`labelFromSpecPath`) and skip `assertSafeSourceId`. A spec at `/x/clawql-memory/openapi.yaml` would therefore join the first-party family. This is operator-controlled, so the risk is low.

## Counterexamples

**All eight are resolved:**

| Id  | Severity             | Issue                                                                                                                                              | Landed                            | Residual                                                                                                                                                                 |
| --- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | high                 | IFC label squatting via source names (`clawql-*`, `public`)                                                                                        | #1607                             | Operator-path labels only (see pickup item 3 small follow-ups).                                                                                                          |
| C2  | high (claims ledger) | Lean IFC model lacked the first-party family rule                                                                                                  | #1607                             | None. Lean models the _prefix_ family and the code uses the registry, which is a subset of it, so Lean's "never flows" theorems still hold for the code.                 |
| C3  | medium, latent       | Seals collapse `Date`, `Error`, `Map` and `Set` to `{}`; a `Date` reload re-seals differently; a `Uint8Array` collides with the index-keyed object | #1613, #1618                      | None. Non-plain objects are rejected at append, and the error names the field.                                                                                           |
| C4  | low                  | Lone surrogates collide with U+FFFD                                                                                                                | #1613, #1618                      | None. Ill-formed strings are rejected at append. Verify still re-hashes legacy rows without throwing (#1618).                                                            |
| C5  | info                 | `-0` sealed as integer 0; the encoder comment claimed Node byte-compatibility                                                                      | #1613                             | None. The comment is corrected and there is a `-0` golden test.                                                                                                          |
| C6  | high (erase claim)   | Erase leaves titles and paths in `log.md` and `index.md`                                                                                           | #1608, #1639, #1643, #1646, #1649 | Scrub landed; TLA `MemoryErase` + title store-enumeration property; `memory.db` resync and ontology `secure_delete`/`VACUUM`. Git/bucket history of catalog remains DD6. |
| C7  | medium               | Recall over more than 2,000 notes depended on filesystem `readdir` order                                                                           | #1611                             | None. Listing is sorted and uncapped.                                                                                                                                    |
| C8  | medium, latent       | `NaN` and `±Infinity` seal as floats but are stored as `null`; `bigint` seals but makes storage throw                                              | #1613                             | None. Both are rejected at append.                                                                                                                                       |

**How the seal gate works now (#1613, #1618):**

- `assertWormSealPlainJson` runs at append only, in `trail.ts` (as a typed `AuditError`) and in `sealHashChainRecord`.
- It never runs in `recomputeEntryHash` or chain verify, so chains written before #1613 still verify.
- The truncated details in MCP tool results now go through `src/mcp/scrub-detail-json-slice.ts`. It scrubs secrets from the full JSON, then cuts to 500 characters, then calls `toWellFormed()`, so a mid-emoji cut can no longer cause a rejected append that is silently dropped.

## Governance: CC1 (landed, #1614)

- **The flag:** native `kind: "write"` tools park under risk enforcement only when `requireMandatePark: true` is set in `NATIVE_TOOL_POLICY`.
- **Which tools have it:** today only `clawql_settings_update` does, since it can rewrite agent rules (ledger C19).
- **Which tools don't:** `memory_ingest`, `memory_sync`, `network_gateway_heartbeat`, `sources_propose` and the other writes stay unparked. Risk enforcement is on by default, so a blanket park would have stopped everyday writes.
- **Telemetry:** parked writes report `mechanism: "park_write"`.

Evidence:

- Gate tests pin both sides: `clawql_settings_update` parks; `memory_ingest` and the heartbeat don't.
- The C19 wire check reads `evidenceDetail` before and after a parked update, using a value that differs from the current one, and asserts it didn't change.
- The C18 fault preload switches off session IFC only.
- Regulated wire row 11 asserts the real SSRF refusal again (ledger C7/C8).

**Ledger:** C19 is still **Partly assessed**. CC1 is closed; CC3, CC4 and BB3–BB5 remain (`docs/memory/README.md` §C19). Adding more rule-rewriting writes to `requireMandatePark` is a policy decision, made per tool.

## Property tests

`fast-check` is in place (`packages/clawql-audit`). **P2 (WORM canonical seal)** is done:

- **Determinism and round-trip:** the same value gives the same bytes, and `seal(x) == seal(JSON round-trip of x)`.
- **Distinctness and key order:** distinct values give distinct bytes, and key order doesn't matter.
- **Boundary lengths:** 23/24/255/256/65535/65536.
- **Rejection cases:** C3, C4 and C8, plus legacy-verify tolerance.

**Next suites**, in order. Each takes its historical fix commits as named regression seeds; all 37 seeds in the original table resolve on `main`.

| #   | Class                           | Note                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | WORM concurrent append          | **Done (#1621).** N concurrent appenders across K trails; repair marker under lock; Q2 multi-process trail worker.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| P3  | Atomic consume, at most once    | **Done (#1622).** Consume + native resume + outcome-unknown redrive (sqlite/file properties; Postgres integration race).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| P4  | Payment idempotency             | **Done (#1623).** Atomic JSON (fsync after rename) + fail-closed corrupt reads; stale `wx` reclaim with ino/mtime check (shared with pending); real-service ACH/ACP races via `clawql-payments/testing`; seeds `003b61bdf` / `0c0fe0b0b`.                                                                                                                                                                                                                                                                                                                                                                                           |
| P5  | Auth fails closed               | **Done (#1624).** Allow-based near-miss properties + `requireMandatePark`; seeds `d8bbde57a` / `1287a462c` / `f3abb3ca1` / `c7f033118`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| P6  | Path containment                | **Done (#1625).** Hostile-path generator (reject-or-under-root); sql-guard / pdf+anydoc / ingest-file / read_around; O_NOFOLLOW+ino/dev TOCTOU; `sources/<id>/` cachePath; seeds `776c9220c` / `d835cc624`.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| P7  | SSRF classification             | **Done (#1626).** Generated encodings + connect-time undici lookup; decode NAT64/mapped embeds (public allowed); differential vs BlockList reference; seeds `668993eb8` / `cbee1f52c` / `37bed3d7a` / `559c1645d`. Follow-ups: local-use NAT64 all PL lengths; rename upstream `fetchFn`.                                                                                                                                                                                                                                                                                                                                           |
| P8  | Redaction                       | **Done (#1627) — C17 secret scrub** (not e2e harness card/bank/phone in `world.ts`; those stay with Presidio / Privacy Filter / harness). Scrub incl. JSON/URL encodings; idempotence; `scrubDetailJsonSlice` = scrub-unknown → stringify → scrub-text → cut; seeds `a6e9e8629` / `55a4f8eb8` / `7006995e1`. Original seeds `7bea9694d` / `b84526326` / `aa899f9a4` are harness-only.                                                                                                                                                                                                                                               |
| P9  | Sync merge, no loss             | **Done (#1628).** Conditional byte + manifest puts; GCS single-writer escape; leftover adopt; seed `8ece734d4`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| P10 | Tenant isolation                | **Done (#1629).** Two orgs, random ops through real managed stores; lists never leak foreign ids; actor writes leave the other org's durable tree unchanged; cross-org by-id is not-found (not forbidden). Seeds `ac6ad7178` / `4ed253e7d` / `50d798f0d`. Per-org audit feed, deploy-scoped route refusal and a structural route scan; SQLite files hashed as sorted row dumps (#1642, #1648).                                                                                                                                                                                                                                      |
| P11 | Label growth and IFC family     | **Done (#1630).** Labels only grow; `mayFlow` monotone under from-set growth; generators cover `public`, registry `source:clawql-*`, squat prefix, reserved ids; Lean oracle on the agreement pool; production never allows more than Lean on squats. Seeds `984aebceb` / `dccb92bf6` / `409f5ae4c` / `06e0e6f03`. Allowlist monotonicity + Lean `allowlist_grow_monotone` and production ≡ `leanOracleMayFlowAllow` under random allowlists (#1652, #1656, #1659; Lean `mayFlowAllow` has no first-party family rule — the differential always puts `dest` in `allowedSourcesByDest` so production never takes the family branch). |
| P12 | Pattern anchoring               | **Done (#1632).** `toolPattern` matches iff full tool name; rejects unanchored substring hits; fail-closed invalid regex. Seeds `89a1719db` / `e43fd09eb`. Alternation cases `a                                                                                                                                                                                                                                                                                                                                                                                                                                                     | b`/`x | .*_y` (#1645). |
| P13 | Resource caps and atomic writes | **Done (#1633).** MemoryBackend + audit ring bounded by cap; atomic JSON crash phases leave old∨new∨missing, never torn; corrupt reads fail closed. Seeds `55bc9d868` / `211d5ae2e` / `e8e6a1cc5`. Crash injection now drives the real `writeJsonObjectFileAtomic` via a `node:fs` mock, with an exact-payload check (#1653, #1657).                                                                                                                                                                                                                                                                                                |
| P14 | Catalog round-trip              | **Done (#1634).** Random titles/paths (`]`, `)`, `-->`, `<`, `>`, Unicode) round-trip through `clawql-catalog-json`; HTML comment stays closed. Seeds `a458655ec` / `5e45fe01f`. Planted-block titles: markers parsed from the last match, `<`/`>` in titles rendered as `‹`/`›` (#1640).                                                                                                                                                                                                                                                                                                                                           |

## Speed (landed)

**Recall:**

- **S1, warm lexical snapshot (#1610):** a generation counter plus a walk/`stat` fingerprint.
- **S1 option 2 and C7 (#1611):** trigram candidates with exact `keywordScore` parity, plus an uncapped, sorted listing.
- **Incremental warm-cache updates on ingest and erase (#1612):** includes the EE1 index read-back (`a275eedc5`).
- **Parity gate:** `lexical-index.parity.test.ts` checks that indexed scores are bit-identical to the full scan.
- **Measured** (PR descriptions, not yet committed as evidence):
  - End-to-end `memory_recall` at 10,000 notes went from 1314 ms to 308 ms, **about 4.3×**.
  - The score step went from 42 to 7 ms at 2,000 notes, and from 81 to 31 ms at 10,000.

**Ingest, S2 (#1615):**

- **S2(a), catalog:** `index.md` and `_INDEX_*` keep their rows in a `clawql-catalog-json` HTML comment, with `<` and `>` escaped so the comment can't be broken.
  - Each update lists paths (no decryption), keeps known titles, and decrypts only paths it hasn't seen.
  - Notes added or removed in Obsidian, by sync or by git show up again, and erase deletes are honored.
- **S2(b), `memory.db`:** `memory_ingest` and external ingest sync only the written documents. Wikilinks still resolve, because existing titles are merged into the slug map from `vault_document`. Nothing outside the batch is deleted.
- **Full rebuild:** call `updateProviderIndexPage(vaultRoot)` with no mutations, or `syncMemoryDbForVaultScanRoot`.

**Not yet 100×, and known limits:**

- A warm recall still lists the vault and `stat`s every file to compute the fingerprint, so it is O(files) syscalls per query. Reaching 100× needs a change feed or a cheaper fingerprint (directory mtimes plus a periodic full check). Claims and README wording should say about 4× end-to-end.
- **Titles edited outside ClawQL:** the catalog keeps the old title until a full rebuild.
- **Notes edited outside ClawQL:** they aren't re-embedded on ingest.
- **Full rebuild is internal only:** there is no operator CLI for it yet.
- **Very large vaults:** consider persisting the lexical snapshot to SQLite rather than holding decrypted bodies in memory. With crypto-shredding on, an erased note's plaintext stays in process memory until the next walk misses the cache.

## Delete

**Repo size:** 6,950 tracked files.

**D1 step 1 (landed, #1619):**

- **Derived GraphQL out of git:** 120 Omnigraph-generated `introspection.json` and `schema.graphql` files (about 51 MB) are no longer tracked and are now gitignored. Only Linear's vendor SDL stays tracked.
  - At runtime, the proxy still builds its schema from OpenAPI.
  - `tools.ts` falls back to live proxy introspection when a file is missing.
  - Pregenerate is left out of npm and Docker on purpose (documented), so installed builds introspect on the first GraphQL `execute`.
- **The `clawql-providers` package:**
  - A SHA-256 lock covers the source specs. At #1619 that was 135 files (96.5 MB, tree digest `32fc9e94…8a74`). Since #1655, `*.md` docs are excluded so prose edits don't move the pin: now 126 files (96,435,980 bytes, about 92 MB), tree digest `a8813e89…135c`.
  - `providers:verify-lock` runs in CI.
  - `getPackageRoot` delegates to `resolveProvidersRoot`.
  - `CLAWQL_PROVIDERS_ROOT` accepts only a root with a `providers/` folder inside, or a folder named exactly `providers`. Anything else throws.
- **`providers:pack-artifact`:** checks the tree against the lock before packing and refuses on mismatch. It pins `treeSha256`, and builds the tar and gzip deterministically when GNU tar is available.
- **D1 hardening (#1637; verify-on-load docs #1655):** `createRequire` prefers the `clawql-mcp` package root before walking up; `CLAWQL_PROVIDERS_ROOT` is verified against the lock on load (cached by lock mtime+size; tree edits alone are unnoticed); symlink verify issues; `VENDORED_SCHEMA_SDL_PATHS` (Linear) with matching `.gitignore`; one walk-rule source via `load-digest-api.mjs`; S4 parent records `spawnToExitMs`; `*.md` excluded from the lock.
- **S4 cold-start board** (`docs/benchmarks/s4-providers-cold-start/`): a fresh child process per sample, 5 rounds, timing `loadSpec()` only.

  | Arm       | Parse OpenAPI (p50) | Prebuilt `catalog.sqlite` (p50) |
  | --------- | ------------------: | ------------------------------: |
  | `github`  |            2,307 ms |                          9.8 ms |
  | `default` |            7,474 ms |                         40.6 ms |
  | `empty`   |               63 ms |                               – |

**D4 (landed, #1616):**

- **Deleted:** the six unused `training/methods/*.ts` stubs, `training/data/augmentor.ts`, and the draft `clawql-k8s-operator` package. That removed about 3,350 lines in all.
- **Docs:**
  - The aws-celld-burst spec now describes the operator as spec-only, and the mirrors are regenerated.
  - YAML frontmatter is stripped at render time (`generate-agent-markdown.mjs`, `markdown-to-html.ts`).
  - The training-pipeline doc notes the deletions.

**Still to do:**

- **D1 step 2b:** the locked OpenAPI/Discovery tree under `providers/` is about 92 MB and still most of the repo's lines. See pickup item 1 (consumer path this PR; git delete follows).
- **D2 and D3:** the Next docs app is about 134k lines, and the committed mirrors are 32.7k lines (`apps/docs/src/generated`) and 34.1k lines (`apps/docs-astro/src/content`). Since 1 November the two docs apps have had 97 and 10 commits. See pickup item 2.

**Keep:**

- the `gdp-mistakes.ts` negative tests, which are in six packages
- the payment rails, unless a rail has usage evidence for removal and an owner's yes

**Not re-verified:** the orphan count (45 files, about 5.2k lines). Run `knip` for that.

## Done

- [x] #1606: agent-text ablation, plus claim and skills CI guards.
- [x] C1 and C2 (#1607): reserved source ids, registry-based first-party IFC, the Lean family rule and a wider differential pool.
- [x] C6 (#1608): erase scrubs `log.md` and rebuilds `index.md` under the vault lock; WORM `incompleteCatalog`; the history caveat is documented.
- [x] S1 option 1 (#1610): warm lexical cache plus walk fingerprint.
- [x] S1 option 2 and C7 (#1611): trigram candidates plus an uncapped, sorted listing.
- [x] S2, lexical side (#1612): warm-cache mutation is O(written); EE1 read-back.
- [x] P2 with C3, C4, C5 and C8, plus `fast-check` (#1613).
- [x] WORM seal follow-up (#1618): the gate runs at append only, verify tolerates legacy rows, and truncation is scrubbed first and kept well formed.
- [x] CC1 (#1614): the `requireMandatePark` scope (`clawql_settings_update`), the `park_write` mechanism, a real SSRF wire row, and a before/after settings check.
- [x] S2(a) and S2(b) (#1615): durable catalog JSON, path-list reconcile and partial `memory.db` sync.
- [x] D4 (#1616): unused stubs and the k8s-operator draft removed; docs scrubbed; frontmatter stripped at render.
- [x] #1617: Helm Pass 7 Postgres secret in the NATS IDP example (split out of #1615).
- [x] D1 step 1 (#1619): derived GraphQL out of git, the `clawql-providers` digest lock with a CI check, verify-before-pack with a pinned `treeSha256`, a strict `CLAWQL_PROVIDERS_ROOT`, and the S4 cold-start board.

## To do

- [x] P1 WORM concurrent append (#1621).
- [x] P3 atomic consume + redrive (#1622).
- [x] P4 payment idempotency (#1623): atomic JSON + stale-lock + multiprocess real-service properties.
- [x] P5 auth fails closed (#1624).
- [x] P6 path containment (#1625): vault/sync/documents/`resolveSafePathUnder`; seeds `776c9220c` / `d835cc624`.
- [x] P7 SSRF classification (#1626).
- [x] P8 redaction (#1627): C17 scrub + `scrubDetailJsonSlice` scrub-before-cut.
- [x] P9 sync merge (#1628).
- [x] P10 tenant isolation (#1629): two-org random ops; seeds `ac6ad7178` / `4ed253e7d` / `50d798f0d`.
- [x] P10 impersonation follow-ups (#1638): target must be on `listManagedTeamEffect` for the session org; durable JSONL under org-scoped home (`orgs/<orgId>/…` in multi-tenant).
- [x] P11 label growth / IFC family (#1630): monotone `mayFlow` + Lean oracle; seeds `984aebceb` / `dccb92bf6` / `409f5ae4c` / `06e0e6f03`.
- [x] P10 hashOrgTree sqlite skip (#1631): ignore WAL checkpoint byte churn in tenant isolation suite. Superseded by #1642: SQLite files are hashed again as sorted row dumps.
- [x] P12 pattern anchoring (#1632): full-string `toolPattern`; seeds `89a1719db` / `e43fd09eb`.
- [x] P13 resource caps / atomic writes (#1633): MemoryBackend + audit ring caps; atomic JSON crash injection. Seeds `55bc9d868` / `211d5ae2e` / `e8e6a1cc5`.
- [x] P14 catalog round-trip (#1634): `clawql-catalog-json` encode/parse; comment stays closed. Seeds `a458655ec` / `5e45fe01f`.
- [x] D2 cutover prep (#1635): dual-write skills + security-scan history to `apps/docs-astro`; CI Astro static build.
- [x] D2 follow-up (#1644, #1650): Astro static `/.well-known/agent-skills/index.json`, `agent-card.json` (version from root `package.json`), `acp.json`, `api-catalog` (`_headers` for linkset content type + RFC 9727 `Link`) + CI asserts; CI regenerates the skills index and fails on drift.
- [x] D1 step 2a (#1636): CI `providers:pack-artifact` + extract-verify + upload `clawql-providers-sources` artifact; `CLAWQL_PROVIDERS_ROOT` on verify. Specs remain in git until 2b.
- [x] D1 step 2b consumer path (#1662): stage → Docker pack extract → resolve fallback; `.dockerignore` whitelists `scripts/providers/`.
- [ ] D1 step 2b git delete (small follow-up after npm release): remove locked OpenAPI/Discovery from git; keep Markdown; drop clawql-mcp `files` providers once publish is live.
- [x] MEMORY_EDITED erasable-safe WORM (#1661).
- [x] D1 hardening (#1637): `createRequire` root resolution, lock check on load, symlink issues, vendored-SDL list, one source for the walk rules, S4 `spawnToExitMs` + committed `results-all-providers.json`. Verify-on-load cost/cache docs and `*.md` lock exclusion (#1655).
- [x] D2 Pages preview (#1663): Functions `Accept: text/markdown`, extended static discovery + `agent-markdown.json`, deploy workflow to `clawql-docs-astro`.
- [x] D2 pre-flip blockers (#1664): PAYMENT-REQUIRED header collision, Function `next()` agent headers, `_headers` `! Cache-Control`, assert imports real negotiate module.
- [x] D2 hostname cutover (#1665): `docs.clawql.com` → Astro Pages via `clawql-docs-pages-proxy` (native Pages CNAME deferred until Zone DNS Edit).
- [ ] D3: stop Astro reading `apps/docs`, then drop the Next docs app from the repo; keep OpenNext Worker deployed for rollback.
- [x] C6 follow-up (#1639): TLA+ `MemoryErase` + `erase.store-enumeration.property.test.ts`.
- [ ] Commit the recall bench evidence, and add the recall case to `hotpath-micro.mts`.
- [ ] A warm recall below O(files) (change feed or cheaper fingerprint), if the 100× target still matters.
- [ ] An operator command for a full catalog and `memory.db` rebuild.
- [ ] Rename the review ids to CX1–CX8 in ledger text.
- [ ] Optional: validate `CLAWQL_SPEC_PATHS` labels against reserved ids.
- [ ] Open from the invariant inventory: `MEMORY_EDITED` keeps erasable content in WORM (blocks #1597); C19 items CC3, CC4 and BB3–BB5.

**Deferred nits** (accepted as non-blocking during review; pick up opportunistically):

- [ ] P1: on a tip-ahead `ChainGap`, call `chain.loadTip` before failing and say the entry was written; add `BEFORE UPDATE`/`BEFORE DELETE` abort triggers on local `worm_entries`; move `stop()`/`close()` into `finally` in the tip-ahead test.
- [ ] P7: decode local-use NAT64 (`64:ff9b:1::/48`) with every RFC 6052 prefix length and refuse if any is private; rename upstream `fetchFn` options (`detectSourceFromUrl`, `ProposeSourceParams`) to `unsafeFetchForTests`.
- [ ] P8: base64 (Basic-auth) secret variants; object keys stay unscrubbed by design (pinned in a test).
- [ ] P9: single `GET` returning body + `ETag` when adopting a leftover object.
- [ ] P5: reject blank entries in EMA connector `audience` arrays and ignore blank values in `idJagAudienceMatches`.

## Review follow-ups (#1629–#1639 review → #1638–#1659)

All closed and merged.

| PR                  | Fix                                                                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #1638               | Impersonation target must belong to the session org; durable JSONL under the org's home.                                                                                                                             |
| #1640               | P14: catalog markers parsed from the last match; `<`/`>` in titles rendered as `‹`/`›`.                                                                                                                              |
| #1641, #1647        | `AuditPage` loads `/api/managed/audit`; demo incident and chain banner only for `source: "fixture"`; demo-only buttons disabled.                                                                                     |
| #1642, #1648        | P10: SQLite files hashed as sorted row dumps (no more skip); odd table names via `quoteIdent`.                                                                                                                       |
| #1643, #1646, #1649 | CX6: stronger erase probe found and fixed titled chunks left in `memory.db`; scan-root-aware resync; ontology deletes persisted before `VACUUM`.                                                                     |
| #1644, #1650        | D2: Astro static `.well-known` discovery with correct version and headers; skills-index drift check in CI.                                                                                                           |
| #1645               | P12: alternation anchoring cases.                                                                                                                                                                                    |
| #1652, #1656, #1659 | P11: allowlist monotonicity, from-set growth under allowlists, Lean/TS allowlist agreement, Lean multi-label proof; comment that Lean `mayFlowAllow` is allow-list-only (differential keeps a map entry for `dest`). |
| #1653, #1657        | P13: crash injection through the real `writeJsonObjectFileAtomic`, exact payload check.                                                                                                                              |
| #1654, #1658        | Impersonation audit: start fails closed (503) before activation; stop always clears the session and reports `auditWritten: false` (207) if the durable write fails.                                                  |
| #1655               | Verify-on-load cost/cache docs; `*.md` excluded from the providers lock.                                                                                                                                             |
