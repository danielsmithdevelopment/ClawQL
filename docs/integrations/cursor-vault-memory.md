# Cursor IDE: vault memory (rule, skill, and MCP tools)

This document explains how **ClawQL’s Obsidian vault tools** (`memory_ingest`, `memory_recall`) connect to **Cursor** via a project **rule** and **skill**, so agents persist and recall context consistently.

For **Agent SDK** bots (versioned Markdown/TypeScript projects with `mcp-connections/` / hooks / evals), see **[cursor-agent-sdk.md](./cursor-agent-sdk.md)** and **[ADR 0017](../adr/0017-agent-client-protocol-first-adapters.md)** (Agent Client Protocol–first adapters).

---

## Prerequisites

| Requirement                         | Role                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **ClawQL MCP** configured in Cursor | The agent can call MCP tools (stdio or HTTP, per your setup).                                                                                                                              |
| **`CLAWQL_OBSIDIAN_VAULT_PATH`**    | Points the server at a writable vault directory. Without it, vault tools return an error; see **[README.md](../../README.md)** and **[memory-obsidian.md](../memory/memory-obsidian.md)**. |

---

## Three layers (how they fit together)

### 1. MCP tools (ClawQL server)

- **`memory_ingest`** — Writes structured Markdown under **`Memory/`** in the vault (YAML frontmatter, optional **`[[wikilinks]]`**, dedup by content hash). Implementation: **`packages/clawql-memory/ingest/`** (MCP handler: **`clawql-memory/plugin`**). Optional **`toolOutputsFile`**: server reads a large file from disk (allowlisted via **`CLAWQL_MEMORY_INGEST_FILE_ROOTS`**). See **[mcp-tools.md](../mcp/mcp-tools.md)** and **[memory-obsidian.md](../memory/memory-obsidian.md)**.
- **`memory_recall`** — Keyword search, wikilink graph walks, optional vector leg when configured. Implementation: **`packages/clawql-memory/recall/`** (MCP handler: **`clawql-memory/plugin`**). See **[memory-db-hybrid-implementation.md](../memory/memory-db-hybrid-implementation.md)** for the **`memory.db`** sidecar.
- **`cache`** (**ClawQL Core**, always registered) — **Ephemeral LRU** key/value in this process only — **not** the vault. Use for temporary session state; use **`memory_ingest`** / **`memory_recall`** (set **`CLAWQL_ENABLE_MEMORY=0`** to hide vault tools) for anything that must persist. See **[cache-tool.md](../mcp/cache-tool.md)**.
- **`audit`** (always on) — **Ephemeral** in-process event ring buffer — **not** the vault and **not** a compliance system by itself; use **`memory_ingest`** for durable trails. See **[enterprise-mcp-tools.md](../mcp/enterprise-mcp-tools.md)** ([#89](https://github.com/danielsmithdevelopment/ClawQL/issues/89)).

These tools are **transport-agnostic**: any MCP client can call them. Cursor’s agent is one such client.

### 2. Cursor rule (always on)

| File                                                                                    | Purpose                                                                                                                                                                      |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[`.cursor/rules/clawql-vault-memory.mdc`](../.cursor/rules/clawql-vault-memory.mdc)** | **`alwaysApply: true`** — reminds the agent to use **`memory_recall`** early and **`memory_ingest`** after important outcomes, and points to the skill for **deep** ingests. |

Rules live in the repo and apply to chats in this workspace (when Cursor loads project rules).

### 3. Cursor skill (deep playbook)

| File                                                                                                   | Purpose                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **[`skills/product/clawql-vault-memory/SKILL.md`](../../skills/product/clawql-vault-memory/SKILL.md)** | Product skill **`clawql-vault-memory`** (also published under `/.well-known/agent-skills/`): field-by-field tool usage, structured **`insights`** templates, wikilink strategy, **`sessionId`** / **`append`**, recall parameters, anti-patterns. |

Published agent clients load the skill from the well-known index; in this monorepo you can also point a coding agent at **`skills/product/clawql-vault-memory/SKILL.md`**.

**Rule vs skill:** the **rule** establishes the _habit_ (recall + ingest). The **skill** holds the _procedure_ for thorough notes.

---

## For humans using Cursor

1. **Open this repo** in Cursor so **`.cursor/rules/`** load (and optionally attach the product skill from **`skills/product/`**).
2. **Configure ClawQL MCP** and the vault path so tools succeed.
3. **Chat as usual** — the rule nudges the agent toward recall/ingest.
4. For a **rich vault note**, ask the model to follow the **clawql-vault-memory** skill (or paste a pointer to **`SKILL.md`**).
5. **Manual edits** — you can always edit **`Memory/*.md`** directly in Obsidian or any editor; the MCP tools are optional automation on top of plain files.

**Manual MCP invocation:** There is no separate ClawQL CLI for `memory_ingest`. Options: ask the agent in chat, use any MCP-capable client, or edit Markdown yourself. See discussion in repo issues / README as needed.

**Personal vs repo scope:** To reuse the same skill in **other** projects, copy **`skills/product/clawql-vault-memory/`** or install a copy under **`~/.cursor/skills/`** (Cursor personal skills).

---

## Related documentation

| Doc                                                                                    | Topic                                              |
| -------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **[memory-obsidian.md](../memory/memory-obsidian.md)**                                 | Why a vault, `Memory/`, wikilinks, index pages.    |
| **[mcp-tools.md](../mcp/mcp-tools.md)**                                                | All MCP tools, JSON-shaped examples.               |
| **[cache-tool.md](../mcp/cache-tool.md)**                                              | **`cache`** vs vault memory, LRU, env.             |
| **[enterprise-mcp-tools.md](../mcp/enterprise-mcp-tools.md)**                          | Optional **`audit`** vs vault; enterprise roadmap. |
| **[memory-db-hybrid-implementation.md](../memory/memory-db-hybrid-implementation.md)** | `memory.db`, recall implementation.                |

---

## Repo file reference

| Path                                            | Type                                  |
| ----------------------------------------------- | ------------------------------------- |
| `.cursor/rules/clawql-vault-memory.mdc`         | Cursor rule (always apply)            |
| `skills/product/clawql-vault-memory/SKILL.md`   | Product skill (deep ingest + recall)  |
| `apps/docs/public/.well-known/agent-skills/...` | Published mirror of `skills/product/` |
| `packages/clawql-memory/src/ingest/`            | `memory_ingest` implementation        |
| `packages/clawql-memory/src/recall/`            | `memory_recall` implementation        |
