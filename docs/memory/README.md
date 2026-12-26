# ClawQL memory

This is the hub for ClawQL memory: what ships today, what is in review, and where the design is going. The detailed references below remain authoritative for their own topics. This page links them together and records the direction.

Status labels used on this page:

- **Shipped:** on `main`.
- **In review:** in an open PR.
- **Proposed:** design direction only. Nothing here is a product claim until it ships and is measured.

## At a glance

| Layer                         | What it is                                                                                                                                                 | Status            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Notes                         | OKF v0.2 Markdown under `Memory/` in the vault. Human-readable, Obsidian-friendly, git- or bucket-synced.                                                  | Shipped           |
| Derived index                 | `memory.db` (chunks, MiniLM vectors, wikilink edges). Optional pgvector. `ontology.db` for ClawQL's ontology layer. `Memory/index.md` and `Memory/log.md`. | Shipped           |
| Recall                        | `memory_recall`: IDF keyword, vectors, wikilink hops, structured ontology filters, optional Onyx.                                                          | Shipped           |
| Edits                         | `memory_edit`: exact string replace with a hash precondition.                                                                                              | In review (#1597) |
| Audit                         | Durable hash-chained WORM, on by default locally. The MCP `audit` tool is a separate in-memory view; `clear` empties only that view.                       | Shipped           |
| Erasure                       | Per-note keys, destroyed on erase (crypto-shredding).                                                                                                      | Shipped           |
| Event log as a memory source  | Agent search over an immutable event log, with notes as derived views.                                                                                     | Proposed          |
| Sectioned recall with budgets | One response with a section per source, reserved and burst token budgets.                                                                                  | Proposed          |
| Taxonomy-steered dreaming     | Consolidation organized by a shared taxonomy, which it also proposes changes to.                                                                           | Proposed          |

## 1. What ships today

### Storage

- **Source of truth for notes** is Markdown with OKF v0.2 frontmatter under `Memory/`. `type` is required (default `context`). Trust signals are `generated`, `verified`, `sources`, `stale_after`, `status` and `superseded_by`. See [okf.md](./okf.md).
- **`memory.db`** (sql.js) sits beside the vault. It holds documents, `paragraph_v1` chunks, vectors and wikilink edges. See [memory-db-schema.md](./memory-db-schema.md) and [memory-db-hybrid-implementation.md](./memory-db-hybrid-implementation.md).
- **Vectors are mandatory.** By default they are in-process MiniLM ONNX, with no API key. Keyword-only recall measured worse than grep and is break-glass only (`CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY=1`). See [hybrid-memory-backends.md](./hybrid-memory-backends.md).
- **Postgres and pgvector** are optional for shared or HA storage. Vectors are dual-written by default.
- **Optional integrity aids:** Cuckoo membership (`CLAWQL_CUCKOO_ENABLED=1`) and Merkle snapshots (`CLAWQL_MERKLE_ENABLED=1`).
- **Team sync:** `memory_sync` and `clawql sync` push and pull with a manifest and merge-on-push. See [team-vault-sync.md](../getting-started/team-vault-sync.md).

### Writes

- **`memory_ingest`** writes OKF notes, updates `Memory/index.md`, and appends to `Memory/log.md`.
- **Who can see a note:** [note-visibility.md](./note-visibility.md). Two settings: everyone in the company, or only the owner. Admin inventory of private items is a product rule, not encryption.
- **Session IFC** (ADR 0015) blocks untrusted labels from reaching the vault. First-party `source:clawql-*` labels may flow in.
- **File-based ingest** (`toolOutputsFile`) requires `CLAWQL_MEMORY_INGEST_FILE_ROOTS`. There is no cwd default.

### Recall (`memory_recall`)

| Source     | What it does                                                                                                     | Default                                                                      |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `vault`    | IDF keyword ranking over notes. `idf` is the only ranker; `bm25` was removed in 8.0 after it washed against IDF. | On                                                                           |
| `vector`   | KNN over chunk vectors (sqlite BLOBs or pgvector).                                                               | On                                                                           |
| `link`     | Wikilink hops from seed hits.                                                                                    | On, with `vault`                                                             |
| Structured | `schema` plus `filters` over ClawQL's ontology layer (`queryType: structured_predicate`).                        | When the request carries a schema                                            |
| `onyx`     | Enterprise search hits and follow-up hints.                                                                      | Off. Enable with `CLAWQL_MEMORY_RECALL_HYBRID_ONYX=1` or explicit `sources`. |

Response behaviour:

- **Index-first survey.** By default the response includes a cheap catalog from `index.md` and recent `log.md`. On large vaults, only candidate bodies are loaded. (#1604 keeps the full directory walk by default; `CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN=1` skips only when the catalog and `memory.db` agree — notes neither has indexed won't be found; see §4.2.)
- **Two result views.** `results` holds the vault hits (backward compatible). `hits` holds normalized hits across sources.
- **Fusion.** When two or more source kinds contribute, `hits` is reordered with reciprocal rank fusion keyed on path (`k = 60`). The list is reordered, not truncated. Disable with `CLAWQL_MEMORY_RECALL_RRF=0`.
- **Per-source reporting.** `sourcesUsed` lists what was queried and `sourceNotes` says why a source was skipped. `followUps` suggests specialist tools.
- **OKF trust signals.** Notes with `status: retracted` are excluded. `stale` notes, and notes past `stale_after`, are down-weighted.
- **Removed in 8.0:** the `CLAWQL_MEMORY_RECALL_HYBRID` master switch (no content gain on the cohort), the `bm25` ranker, and the CodeGraph surface.

### Erasure

- **Crypto-shredding.** Each Memory note is encrypted with its own AES-256-GCM key under `.clawql/note-keys/`. This is the default for the git backend; force it with `CLAWQL_MEMORY_CRYPTO_SHRED=1`.
- **What erase does.** It removes the file, purges `memory.db`, pgvector and `ontology.db`, and destroys the key. Git history and bucket copies keep only ciphertext.
- **WORM record.** WORM records `MEMORY_RETRACTED` with an opaque `pathId` and a content hash only, never the path or body.
- **Training exclusion.** The content hash goes into `.clawql/erasure-deny.json` so inference export skips it.

See [memory-obsidian.md § Erasure](./memory-obsidian.md#erasure-crypto-shredding) and the [gateway ladder erasure spec](../specs/inference/gateway-ladder-v0.1.md#erasure).

### What has been measured

- **Keyword-only versus grep:** keyword-only recall loses to grep on shared-vocabulary corpora, which is why vectors are mandatory.
- **PageIndex A/B** ([pageindex-ab-eval-spec-v0.1.md](../benchmarks/pageindex-ab-eval-spec-v0.1.md); the harness is archived in git history only):
  - The archived run found that merging an extra source into same-size top-k fusion displaced correct results.
  - A union with a larger context budget was the only merge that beat IDF, but it was confounded by the bigger budget.
  - Those numbers are quarantined and are not current ClawQL performance. The design lesson still shapes the proposals below: same-size fusion can drop good results.

## 2. In review

### `memory_edit` (#1597, ADR 0019)

- **Edit model.** An exact, unique string replace guarded by `expected_hash`, so the note must not have changed since it was read.
- **Audit record.** WORM records `MEMORY_EDITED` with opaque `pathId` and **keyed** HMAC digests (per-note key destroyed on erase) — no readable path, title, plaintext fragments, or guessable plain SHA-256 of short strings. `wormRef` stays plain whole-note `sha256:` for deny-list linkage. Emit sanitize is lookup-only (no path-map creates); emitters pass `vaultRoot`. CX6 erase store-enumeration covers the full lifecycle including post-erase recall.
- **C19 policy-path protection.**
  - _Shared write gate:_ every vault write (`writeVaultTextFileAtomicEffect`) refuses notes under policy-feeding prefixes, with protected basenames, or with protected OKF `type` values. It reads `type` with the same parser as the note readers and refuses a repeated `type` key.
  - _Sync pull:_ skips protected notes.
  - _OKF migration:_ skips protected notes and reports them.
  - _CC1 closed:_ write natives with `requireMandatePark` (e.g. `clawql_settings_update`) park under risk enforce; ordinary writes like `memory_ingest` do not.
  - _CC3 / BB4 closed:_ denylist matches after NFKC + `_`→`-` spelling normalize (paths and OKF types), case-insensitive prefix compare, refuse `..` in-gate, and realpath of symlink aliases when `vaultRoot` is set.
  - _CC4 closed:_ sync-pull uses only the real clawql-memory gate; import failure or gate throw fails closed (no hand-copied denylist).
  - _BB5 closed:_ `memory_edit` stamps gateway session labels (transport/env key — never caller `sessionId`); mismatched `sessionId` is refused.
  - _BB3 closed:_ `memory_recall` and `read_around` return note `ifc_labels` (`sessionIfcLabels`); the MCP wrap passes them as `extraLabels` for both note-read tools so a clean session that reads a tainted note becomes tainted.

### Optimization campaign (#1604)

- **Search:** inverted token index with prefix expansion; falls back to a full prep scan when inverted hits are fewer than `limit`, so mid-token substrings are not dropped for agents discovering tools.
- **Recall walk:** directory walk remains the default. Opt-in skip (`CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN=1`) skips only when the catalog and `memory.db` agree; notes neither has indexed won't be found.
- **Invariant ledger:** property tests are labeled **Tested in-process**, not Proved — see [optimization-campaign-invariants.md](../design/optimization-campaign-invariants.md).

## 3. Direction (proposed)

This section draws on "The bitter lesson for agent memory" (Hatchery, Dec 2026), WikiSkill, and ClawQL's own measurements. None of it ships yet.

### 3.1 The event log as a first-class memory source

**The idea.** Compressing experience into notes up front throws away detail before anyone knows what will be asked. An agent that searches an uncompressed event log at query time loses nothing, and does better as models get stronger. The Hatchery essay reports raw-log SQL search matching or beating specialised memory systems on DolphinBench, LongMemEval and BEAM. It also found that reflecting into wiki pages ("dreaming") helped weaker models but added nothing for the strongest. These are vendor numbers; ClawQL should reproduce them before relying on them (§3.5).

**Proposed shape for ClawQL:**

- **Event content lives in an erasable store, not in WORM.** Events are encrypted per subject or per session, using the same crypto-shredding model as notes. WORM keeps hashes, kinds and opaque ids, as it already does for `MEMORY_RETRACTED`.
- **Candidate event sources:**
  - dashboard chat threads (`messages.jsonl`, `activity.jsonl`)
  - RTP traces
  - `Memory/log.md`
  - WORM metadata, joined by id
- **Agents query read-only views,** never raw tables. Views are filtered by tenant and by IFC label. Regulated rows never appear in a view that a community node can reach.
- **Every event hit carries its taint labels** (C18/C19). Raw logs include untrusted tool output, so injected text found by search arrives visibly marked and can never feed policy.

### 3.2 Notes as derived views

Notes become views derived from events, not an independent truth:

- **Every note points to its evidence.** It cites the events it was derived from in OKF `sources`.
- **Notes go stale automatically.** An event newer than everything a note cites, and contradicting it, marks the note `stale`. This is the same pattern as `SkillValidityStore` for skills (see the skills and capability lifecycle doc). OKF `stale` and `superseded_by` already carry the state.
- **Notes earn their place by usefulness.** They act as the cache and index tiers over the log: frequently needed answers, and high-signal pointers into it.
- **Notes matter more for small models.** Strong models can work from raw events. Weaker local tiers benefit from curated notes, so routing in `tier-map.json` can lean on notes for small models and on log search for large ones.

### 3.3 Sectioned recall instead of a single fused list

**The idea.** Return every source's results in its own section and let the agent choose, rather than fusing them into one list. This avoids the displacement seen in the archived PageIndex run.

```json
{
  "query": "...",
  "sections": {
    "vault_keyword": {
      "status": "ok",
      "scoring": "idf",
      "budget": { "reserved": 1000, "burst": 0, "used": 640 },
      "hits": []
    },
    "vector": {
      "status": "ok",
      "scoring": "cosine",
      "budget": { "reserved": 1000, "burst": 1800, "used": 2710 },
      "omitted": { "qualifying": 6, "below_bar": 21 },
      "next": "cursor:vector:2",
      "hits": []
    },
    "graph": { "status": "ok", "scoring": "hops", "hits": [] },
    "structured": { "status": "ok", "hits": [] },
    "event_log": {
      "status": "truncated",
      "hits": [
        { "pointer": "events 4120-4135", "snippet": "...", "taint": "untrusted-tool-output" }
      ]
    },
    "onyx": { "status": "timeout" }
  },
  "seen_in": { "Memory/notes/approvals.md": ["vault_keyword", "graph"] }
}
```

**Rules:**

- **Scores are per section.** IDF, cosine and hop distance are not on one scale. Nothing ranks across sections.
- **Deduplicate without merging.** A note found by several sources appears once, and `seen_in` lists which sources found it. Being found by several sources is itself a signal.
- **Report each section's status:** ok, timeout, error or truncated. One slow source does not fail the call.
- **Hits are pointers with short snippets.** The agent follows up with a read tool, or with `next` cursors, to page deeper. The first response is an overview; depth comes from follow-up calls.
- **Keep the existing fields.** `results` and `hits` stay for compatibility; `sections` is additive.

### 3.4 Token budgets: reserved plus burst

**Proposed defaults, to be tuned:** a 10k-token total. Each section gets 1,000 reserved; the remainder is a shared burst pool.

1. **Reserve.** Each section fills its reserve with its own best hits, after cross-section deduplication.
2. **Return unused reserve.** Reserve a section doesn't use goes to the burst pool.
3. **Count qualifying overflow.** These are hits that didn't fit but clear the section's own quality bar. The bar is relative to that section's top score (or its score drop-off), and becomes calibrated confidence once the fast-decision §7 gate is in place. Raw hit counts are not used: a common tag can produce hundreds of low-value hits.
4. **Share the burst** in proportion to qualifying overflow, with a per-section burst cap so one source cannot crowd out the rest.
5. **Report each section's allocation** (`budget`, `omitted`, `next`), so the agent can see the decision and ask for more.

Constraints:

- **Deterministic.** The same query over the same data gives the same allocation, so evals are repeatable and recall WORM events stay comparable.
- **Steerable.** Requests may pass per-section weights or caps. Later, the fast-decision classifier can predict weights from the query type; for example, "when did we last…" leans toward `event_log`.
- **Smaller tiers get a smaller total.** They can also get a short pre-ranked digest on top of the sections.

### 3.5 Taxonomy-steered dreaming and refinement

**The idea.** Free-form reflection ("dreaming") writes pages with arbitrary names and boundaries, which is one reason it added nothing for strong models in the Hatchery results. Steering consolidation with a shared taxonomy gives the derived views stable structure. Letting consolidation propose taxonomy changes turns it into a loop.

**The taxonomy is layered:**

| Layer      | Question it answers                                 | Borrowed standard           |
| ---------- | --------------------------------------------------- | --------------------------- |
| Vocabulary | What things are called, and which names are aliases | SKOS labels                 |
| Taxonomy   | Broader and narrower concepts                       | SKOS `broader` / `narrower` |
| Ontology   | Types, properties and required facts                | ClawQL's ontology layer     |
| Topology   | Which connections must or must not exist            | SHACL-style shape rules     |

OKF `type`, tags and `ontology_vocabulary_term_match` are the existing footholds.

**The taxonomy steers dreaming:**

- **Placement.** Consolidation updates the note for each concept an event touches, instead of inventing a page. Notes line up with concepts and act as the index tier over the log (§3.2).
- **Deduplication.** Aliases collapse into one note rather than near-duplicates.
- **Scoped staleness.** A new event tagged with a concept re-checks only notes under that concept and its neighbours.
- **Query expansion.** Recall can expand a query through broader and narrower terms and aliases, which addresses the vocabulary mismatch that made keyword-only recall lose to grep.

**Dreaming refines the taxonomy:**

- **Events that don't fit are recorded.** Forcing them into the nearest concept would repeat the up-front compression the event-log approach avoids, so unfit events are kept as the signal for refinement.
- **The leftovers become proposals:** a new concept, a split (one concept covering two clusters), a merge (two used interchangeably) or a rename (usage drift).
- **Proposals are gated like skills:**
  - evidence, meaning the events that triggered the proposal
  - deterministic checks: no cycles, no orphaned notes, shapes still valid
  - human acceptance, so nothing is renamed silently
- **History is kept.** Accepted changes keep aliases and `superseded_by`, so older notes and queries still resolve.

**What to measure.** Add these arms to §3.6:

- taxonomy-steered dreaming
- free-form dreaming
- raw-log search alone

Run each at two model tiers and equal budgets. The expected outcome is that taxonomy-steered beats free-form on the small tier and doesn't hurt the strong tier while raw-log search stays available. If it hurts the strong tier, the taxonomy is compressing too early, and it should steer only the notes, never what the log keeps.

### 3.6 How to evaluate before shipping

Run the PageIndex harness style in the agent loop, at two model tiers and at **equal token budgets**:

- **Arms:**
  - today's `memory_recall`
  - sectioned recall without the event log
  - sectioned recall plus an `event_log` section
  - sectioned recall plus a separate read-only event-log query tool
- **Benchmarks:** LongMemEval and BEAM, plus ClawQL's own held-out sets. Keep frozen held-out suites out of any data used to tune budgets or prompts.
- **Expected outcome, if the essay holds:** event-log search wins on the strong tier, and curated notes help the small tier.

For §3.5, add taxonomy-steered dreaming, free-form dreaming and raw-log search alone as further arms.

Nothing from §3 becomes a product claim until this runs.

## 4. Open questions

### 4.1 `MEMORY_*` WORM and erasure — resolved (option A + keyed digests)

- **Decision.** `MEMORY_EDITED` seals opaque `pathId` plus **HMAC-SHA-256** digests keyed by a per-note secret in the erasable path-map (destroyed on erase) for before/after note bytes and edit fragments — never plaintext or plain SHA-256 of short strings. Emit sanitize is **lookup-only** (never creates path-map rows): readable `path` → existing `pathId`, recall `query` → keyed digest + length, hit paths → `pathId`s (unmapped hits dropped). Emitters that own the note (ingest/edit/migrate) upsert under their write lock and pass `vaultRoot` into emit. `wormInputFromMemoryEvent` never writes `path` and **refuses** path-without-pathId or plaintext `detail.query`.
- **`wormRef` / deny-list `contentHash`.** These stay **plain** `sha256:` of whole-note bytes so they can link to the erasure deny list. Short edit fragments are keyed; whole-note seals are not guessable in practice.
- **Proof.** CX6 erase store-enumeration runs ingest → recall → status → edit → erase → post-erase recall and asserts **no** sealed `MEMORY_*` metadata contains title, path, query, or edit fragments, and that post-erase recall does not resurrect the path-map row; clawql-audit sink tests cover refuse + process-WORM append.
- **Remaining nuance.** Vault-scoped HMAC for recall queries is not destroyed by a single-note erase (queries are not note-bound); WORM alone still cannot reverse without the vault `.clawql/worm-hmac` key.

### 4.2 Other open questions

- **Event-log storage and retention:** which events are kept, for how long, under which keys, and how per-subject erasure maps onto sessions that mix subjects.
- **Event schema:** the minimum columns and views an agent needs (kind, time, actor, labels, pointer, snippet), and whether SQL, FTS5 or both are exposed.
- **Burst policy:** the quality bar per source, and the per-section cap.
- **Stale-note detection:** what counts as a contradicting event, and whether detection is deterministic or model-judged. A model-judged check would need the promotion-gate treatment.
- **Taxonomy home:** whether the taxonomy lives in the vault (Git-versioned, like OKF schema definitions) or in ClawQL's ontology layer, and who may accept changes in a team vault.
- **Catalog completeness:** equal catalog/`memory.db` counts are not a completeness proof. A note added outside ClawQL (e.g. Obsidian) can be missing from both until reindex, so the counts still match while the walk skip would miss it. #1604 keeps the full walk by default; `CLAWQL_MEMORY_RECALL_SKIP_FULL_SCAN` skips only when the catalog and `memory.db` agree, and notes neither has indexed won't be found.
- **Default RRF:** whether to keep it once sections ship. `hits` could stay fused for compatibility while new clients read `sections`.

## Related documents

- [okf.md](./okf.md): the frontmatter contract, trust signals, taxonomy and env knobs.
- [memory-obsidian.md](./memory-obsidian.md): why there is a vault, Obsidian, erasure, and dashboard data paths.
- [hybrid-memory-backends.md](./hybrid-memory-backends.md): SQLite versus Postgres, and vector options.
- [memory-db-schema.md](./memory-db-schema.md) and [memory-db-hybrid-implementation.md](./memory-db-hybrid-implementation.md): the sidecar layout and module map.
- [vector-search-design.md](./vector-search-design.md): vector design history.
- [lifelong-guided-traversal.md](./lifelong-guided-traversal.md): guided traversal.
- [pageindex-ab-eval-spec-v0.1.md](../benchmarks/pageindex-ab-eval-spec-v0.1.md): the fusion and displacement measurements (quarantined numbers; design lesson only).
- [optimization-campaign-invariants.md](../design/optimization-campaign-invariants.md): search/recall property tests and claims-ledger labels (#1604).
- [unified-capability-lifecycle-v0.2.md](../specs/classifier/unified-capability-lifecycle-v0.2.md) and [fast-decision-primitive-v0.4.md](../specs/classifier/fast-decision-primitive-v0.4.md): skills, validity and calibration.
