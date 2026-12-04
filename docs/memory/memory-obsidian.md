# Memory, Obsidian, and the “LLM wiki” pattern

**Hub:** shipped vs in-review vs proposed memory direction lives in **[README.md](./README.md)**. This note explains **why** ClawQL supports an Obsidian vault path and a **`memory_ingest`** tool, in terms readers may have seen described as **Karpathy-style** or **incremental wiki** memory. For all MCP tools (including **`memory_recall`**), see **[mcp-tools.md](../mcp/mcp-tools.md)**.

**Not the vault:** the **`cache`** tool (**ClawQL Core**, always registered) is **ephemeral in-process LRU** storage for session scratch data — it does **not** write Markdown or **`memory.db`**. **`memory_ingest`** / **`memory_recall`** are on by default; set **`CLAWQL_ENABLE_MEMORY=0`** to hide. The **`audit`** tool (**always registered**) is an **in-process** event ring buffer — **not** on disk; not a substitute for persisted compliance records. The optional **`notify`** tool (**`CLAWQL_ENABLE_NOTIFY`**) sends **Slack** messages — outbound notifications, not vault pages. See **[cache-tool.md](../mcp/cache-tool.md)**, **[enterprise-mcp-tools.md](../mcp/enterprise-mcp-tools.md)**, and **[notify-tool.md](../mcp/notify-tool.md)**.

## Beyond one-shot RAG

A common pattern in long-running agent setups is **not** to rely only on retrieving chunks into the prompt for every answer. Instead, the system **persists distilled knowledge as Markdown on disk** and updates it over time: summaries, entities, session takeaways, and links between notes. The model acts partly as an **editor of a small wiki**, not only as a stateless answerer.

That idea has been discussed publicly in connection with [Andrej Karpathy’s `llm-wiki` write-up](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) (gist sketch of an LLM-maintained markdown wiki). Independent summaries and commentary also describe a **two-layer** habit: raw or clipped material in an inbox, then a **compiled** layer the agent curates into stable pages.

## Why Obsidian

**Obsidian** is a practical front-end for that compiled layer because:

- Notes are **plain Markdown files** in a folder (easy to back up, diff, and audit).
- **`[[wikilinks]]`** create a **graph**: forward links and **backlinks** without a custom database.
- You can open the same vault from the desktop app while agents write into it from automation.

ClawQL does not require Obsidian; any editor works. Obsidian is the usual reference because it matches how people **inspect** what agents stored.

## How ClawQL fits in

- **`CLAWQL_OBSIDIAN_VAULT_PATH`** points the MCP server at a vault directory (validated at startup when set).
- **`memory_ingest`** writes structured notes under **`Memory/`** (MCP handler: `clawql-memory/plugin`; logic: `packages/clawql-memory/ingest/`), with YAML frontmatter and optional **`[[wikilinks]]`** to other pages. Optional **`enterpriseCitations`**: a capped list of short rows (e.g. trimmed Onyx hits) stored as a small Markdown block — see **[onyx-knowledge-tool.md](../mcp/onyx-knowledge-tool.md)** §4 / [#130](https://github.com/danielsmithdevelopment/ClawQL/issues/130). Optional **`toolOutputsFile`**: the server can read a **UTF-8 file path** on the server machine (path allowlisted via **`CLAWQL_MEMORY_INGEST_FILE_ROOTS`** — **required**, no cwd default; see [`secure-defaults.md`](../security/secure-defaults.md)) and store it as the tool-outputs block—**large** captures without pasting the body through MCP. After each successful, non-skipped write (and **`memory.db`** sync when enabled), ClawQL can refresh a top-level **`_INDEX_{Provider}.md`** in the same recall subtree — a navigable list of notes with **`[[wikilinks]]`** (disable with **`CLAWQL_MEMORY_INDEX_PAGE=0`**; label via **`CLAWQL_MEMORY_INDEX_PROVIDER`**). See **[#38](https://github.com/danielsmithdevelopment/ClawQL/issues/38)** and **[memory-db-hybrid-implementation.md](memory-db-hybrid-implementation.md)**. Tool reference: **[mcp-tools.md](../mcp/mcp-tools.md)**.
- **`memory_recall`** (`clawql-memory/plugin` → `packages/clawql-memory/recall/`) is **hybrid**: keyword scoring + wikilink graph + **mandatory vectors**. Default **`CLAWQL_VECTOR_BACKEND=sqlite`**: **`memory_ingest`** embeds chunks **in-process** with MiniLM ONNX (**no API key, no Ollama**). Keyword-only recall is a **measured failure mode** (worse than grep on shared-vocabulary corpora) — `CLAWQL_VECTOR_BACKEND=off` is ignored unless **`CLAWQL_ALLOW_KEYWORD_ONLY_MEMORY=1`** (tests/emergencies only). Default embeddings are **local** MiniLM (`CLAWQL_EMBEDDING_PROVIDER=auto` → local); `OPENAI_API_KEY` alone does **not** switch to HTTP — set **`CLAWQL_EMBEDDING_PROVIDER=http`** (and usually **`CLAWQL_EMBEDDING_API_KEY`**) explicitly. See [`secure-defaults.md`](../security/secure-defaults.md). Results include **`reason: "keyword" | "link" | "vector"`**. Tuning: **`CLAWQL_MEMORY_RECALL_*`**, **`CLAWQL_MEMORY_VECTOR_*`**, **`CLAWQL_EMBEDDING_PROVIDER`** (`auto`/`local`/`http`) — see **[README.md](../../README.md)** and **[hybrid-memory-backends.md](hybrid-memory-backends.md)**.

Vectors are **required** for memory. Without them, ClawQL loses to simple grep on real corpora.

For the **structured sidecar** (`memory.db`: chunks, optional chunk vectors, wikilink edges), see **[memory-db-schema.md](memory-db-schema.md)**, **[memory-db-hybrid-implementation.md](memory-db-hybrid-implementation.md)**, and **[hybrid-memory-backends.md](hybrid-memory-backends.md)**.

## Erasure (crypto-shredding)

Vault memory is often **git-backed** (`CLAWQL_MEMORY_BACKEND=git`) and synced to object storage. Deleting a Markdown file removes it from the working tree, but **history still holds the bytes** — `git log` / `git show` (and R2 mirrors of those objects) can bring a note back.

ClawQL therefore **encrypts each Memory note with its own AES-256-GCM key** (stored under `.clawql/note-keys/`, gitignored) and **destroys the key on erase**. Commits and backups keep ciphertext; without the key the content is unreadable everywhere at once, including old clones. This suits a git-backed vault better than rewriting history with `git filter-repo`.

| Step           | What happens                                                                                                                                                                                                                                                  |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ingest / write | When crypto-shred is on (default for git backend; force with `CLAWQL_MEMORY_CRYPTO_SHRED=1`), Memory notes are written as ciphertext envelopes. Plaintext never enters git.                                                                                   |
| Erase          | `DELETE /memory/:slug` (inference) or `runMemoryErase` removes the file, purges `memory.db` / pgvector / `ontology.db`, destroys the per-note key, and deletes the readable path from `.clawql/path-map.json`.                                                |
| WORM           | Emits `MEMORY_RETRACTED` with opaque **`pathId`** + content hash only — never the slug path (paths can be personal data) and never the body.                                                                                                                  |
| Export gate    | Content hash is appended to `.clawql/erasure-deny.json`. Inference export skips matching hashes so erased content cannot re-enter a training set. Existing export files on disk stay operator-owned (**out of band**); use lineage to regenerate if required. |
| OKF catalog    | Erase redacts matching `log.md` bullets to a `pathId` marker and rebuilds `index.md` under the vault write lock. `CLAWQL_MEMORY_OKF_LOG=0` / `CLAWQL_MEMORY_INDEX_PAGE=0` gate **new** writes only — erase still scrubs.                                      |

**Limit (DD6):** crypto-shredding covers **note bodies**. Prior git and bucket revisions of `log.md` and `index.md` may still hold plaintext titles until those files are rewritten or history is rotated. WORM records `okfCatalogHistoryMayRetainTitles: true` on `MEMORY_RETRACTED`.

Disable crypto-shred with `CLAWQL_MEMORY_CRYPTO_SHRED=0` (plaintext history then remains recoverable until rewritten). Spec: **[gateway ladder — Erasure](../specs/inference/gateway-ladder-v0.1.md#erasure)**.

## Dashboard data (Agent Chat)

The ClawQL **dashboard** (local **`npm run dev`** or Helm **`dashboard.enabled`**) uses the **same vault root** as MCP when **`CLAWQL_OBSIDIAN_VAULT_PATH`** is set (local default: **`~/.ClawQL`**). It does **not** mix with **`Memory/`** ingest pages; it keeps operator UI state in a sibling tree:

| Path                                              | Purpose                                        |
| ------------------------------------------------- | ---------------------------------------------- |
| **`Dashboard/chats/index.json`**                  | Thread list (title, timestamps)                |
| **`Dashboard/chats/threads/<id>/meta.json`**      | Per-thread metadata                            |
| **`Dashboard/chats/threads/<id>/messages.jsonl`** | User/agent messages (one JSON object per line) |
| **`Dashboard/chats/threads/<id>/activity.jsonl`** | Per-thread chat API events                     |
| **`Dashboard/logs/agent-chat.jsonl`**             | Cross-thread Agent Chat API log                |

Thread **`id`** values (e.g. **`thread-<epoch-ms>`**) are passed to OpenClaw as **`threadId`** so you can reopen a sidebar chat and continue. **`memory_recall`** does not scan **`Dashboard/`** by default (recall subtree is **`Memory/`**); vault notes from **`memory_ingest`** remain separate from dashboard chat files. See **[dashboard/README.md](../../apps/dashboard/README.md)** and the **[OpenClaw memory_recall case study](../case_studies/openclaw-clawql-memory-recall-agent-chat-2026-06.md)**.

## Wikilinks and semantics

`[[Page Name]]` links are **untyped**: they mean “related page,” not “contradicts” vs “supports.” For richer semantics, teams combine tags, folders, or prose in the note body—same as in human-maintained wikis.

## OKF-compatible frontmatter (shipped)

ClawQL writes [Open Knowledge Format (OKF) v0.2](https://okf.io)–compatible vault notes: Markdown body + YAML frontmatter with required **`type`** (default `context`), OKF v0.2 trust signals (`generated`, `verified`, `sources`, `stale_after`, `status`, `superseded_by`), and ClawQL extensions (`correlation_id`, `worm_ref`, `agent_id`, `verdict`). Obsidian remains the human UI. Successful ingests also maintain OKF **`Memory/index.md`** and append to **`Memory/log.md`**. For **`type: decision`**, prefer the [rationale template](./okf-decision-rationale.md). Schema definitions (entity types) live in **Git**; dynamic memory instances live in **R2/S3** via `clawql sync` / MCP **`memory_sync`** — see **[Team vault sync](../getting-started/team-vault-sync.md)** (manifest + merge-on-push), [Enterprise Ontology](../architecture/enterprise-ontology.md), [ADR 0009](../adr/0009-enterprise-ontology.md), and the dedicated **[OKF memory guide](./okf.md)**.

### Session IFC and `memory_ingest`

Session IFC (ADR 0015, default on) still blocks **untrusted** labels from flowing into the vault. First-party ClawQL native labels (`source:clawql-*`, including ChatGPT extension settings/evidence and vault recall) **may** flow into `memory_ingest` so agents can persist lessons after normal tool use. `memory_ingest` is classified as a **write** without `requireMandatePark` — vault notes are not a C19 rule rewrite. Tools that can rewrite agent/gateway rules (for example `clawql_settings_update`) set `requireMandatePark` and park under risk enforce (CC1).

## See also

- **[team-vault-sync.md](../getting-started/team-vault-sync.md)** — R2/S3/GCS team bucket, sync manifest, Cloud Agent auto-pull defaults.
- **[okf.md](./okf.md)** — OKF v0.2 frontmatter contract, trust signals, taxonomy, env knobs.
- Lint vault notes: `npx clawql-memory lint ./vault` (reports OKF trust-signal issues).
- **[cache-tool.md](../mcp/cache-tool.md)** — optional MCP **`cache`** (ephemeral LRU) vs vault **`memory_*`**.
- **[enterprise-mcp-tools.md](../mcp/enterprise-mcp-tools.md)** — optional **`audit`** (ephemeral buffer) vs vault; metrics/governance roadmap ([#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)).
- **[integrations/cursor-vault-memory.md](../integrations/cursor-vault-memory.md)** — Cursor **rule** + **skill** in this repo for habitual `memory_ingest` / `memory_recall` in the agent.
- **[ClawQL-Agent](https://github.com/danielsmithdevelopment/ClawQL-Agent)** — full stack that combines ClawQL MCP with orchestration and vault-backed memory.
- **[Parity v1 #11](https://github.com/danielsmithdevelopment/ClawQL/issues/11)** — MCP surface aligned with the agent stack (complete). Optional vault vectors for **`memory_recall`** are implemented (**[#16](https://github.com/danielsmithdevelopment/ClawQL/issues/16)** — remaining scope may include spec **`search`** semantics); see **[hybrid-memory-backends.md](hybrid-memory-backends.md)** and **[vector-search-design.md](vector-search-design.md)**.
- **[Enterprise Ontology](../architecture/enterprise-ontology.md)** — typed entity layer, OKF, Git vs R2 storage split, kinetic actions.
- **[PorTAL + Intelligence Flywheel](../inference/portal-flywheel.md)** — intentions for PorTAL-shaped export from OKF vaults.
