# ADR 0019: Explicit vault note edit (`memory_edit`) — string replace

- Status: Accepted
- Date: 2026-12-01
- Related: [ADR 0015 program mode](./0015-program-mode-alongside-search-execute.md), [`docs/mcp/mcp-tools.md`](../mcp/mcp-tools.md), [`docs/security/claims-ledger.md`](../security/claims-ledger.md) (C18 / C19)

## Context

Kenton Varda’s “code mode” guidance keeps **file read/edit as explicit tools** so models avoid nested string escaping. ClawQL already follows that split for APIs (`search` / `execute` / Program Mode) and for reads (`memory_recall` / `read_around`). Writes used only `memory_ingest` (append section or full rewrite). In-place one-line edits forced a whole-note rewrite — worse as notes grow, and nested escaping inside Program Mode.

Models are also trained on specific edit formats (Claude: string replace; GPT-family: apply-patch). Presenting the wrong format makes the model dumber.

## Decision

Ship an MCP tool **`memory_edit`** that edits an existing vault note **in place** via **string replace** (Claude-trained contract). **apply-patch** is a follow-up PR that only adds a presentation format.

| Topic            | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Matching         | `old_string` must match **exactly once**. Clear errors for zero or several matches. Optional `expected_hash` (sha256 of current note bytes) fails closed on concurrent edit instead of overwriting.                                                                                                                                                                                                                                                     |
| WORM             | Record opaque `pathId` plus **keyed** HMAC-SHA-256 digests (per-note path-map key destroyed on erase) of before/after note bytes and of `old_string` / `new_string` — **never** readable path, title, plaintext fragments, or plain SHA-256 of short strings. `wormRef` stays plain whole-note `sha256:` for deny-list linkage. Emit sanitize is lookup-only (no path-map creates); audit sink refuses path-without-pathId. Regulated: fail → rollback. |
| Scope / taint    | Kind **`write`**, `specLabel: clawql-memory` (same family as `memory_ingest`). If replacement text carries untrusted / session IFC labels, stamp them on the note (`ifc_labels` + `clawql-tainted` tag). C18 depends on the label surviving.                                                                                                                                                                                                            |
| Policy paths     | Refuse writes under policy-feeding vault paths (Panguard rules, mandate templates, agent instructions, and notes typed as such) on the **shared vault write path** (`writeVaultTextFileAtomic` + sync pull). Also refuse edits whose **result** would become a policy OKF type (BB2). Defense in depth — denylist is a convention until loaders exist. Do not silently park.                                                                            |
| Format selection | `clientInfo` at initialize may pick **presentation only**. Never authorization. Default (and this PR): string replace. apply-patch later.                                                                                                                                                                                                                                                                                                               |
| Regulated        | Same behavior; WORM diff is **required**. If the diff cannot be recorded, the edit fails (rollback).                                                                                                                                                                                                                                                                                                                                                    |

## Consequences

- Agents can surgically update durable notes without full rewrites.
- Policy-feeding notes are refused for **ingest, edit, import, and sync pull** via one denylist (BB1). C19 stays **partly assessed** until recall-chain coverage (BB3) and remaining write surfaces are complete.
- apply-patch reuses the same matching guards, WORM shape, policy refuse, and taint stamp — only the argument schema changes.
- Follow-ups: ~~case-insensitive / symlink-safe path checks (BB4)~~ **done** with CC3 spelling normalize; gateway attaches session taint without trusting caller `sourceLabels` alone (BB5); tainted edit → recall → refuse policy action (BB3); CC4 sync-pull fallback fail-closed on type/target.
