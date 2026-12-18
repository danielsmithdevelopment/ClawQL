# Agent Chat privacy suite results

Generated: `2026-12-18T01:32:18.813Z`

Overall: **PASS**

This file sits beside Cloud release notes (`docs/release/RELEASE_NOTES_*.md`) so a tagged release can point at the latest privacy gate outcome.

## Coverage

| Check                       | Status | Notes                                                      |
| --------------------------- | ------ | ---------------------------------------------------------- |
| Binary/string scan          | PASS   | Agent Chat sources + `packages/clawql-agents/dist`         |
| Decoy credential path probe | PASS   | Inventory only; agents disabled; fs-audit (strace skipped) |
| Network-namespace smoke     | PASS   | phased / optional                                          |

## Phased (not yet a hard claim)

- Full netns capture across **install → launch → multi-agent session → quit** (packet layer).
- Strace openat coverage when `strace` is absent on the host (Node fs-audit still runs).

## Binary scan

- Files scanned: **26**
- Hits: **0**

## Path probe

- Strace: strace not installed — Node fs-audit preload still ran; install strace for openat coverage
- FS-audit decoy hits: **0**
- Inventory present agents: claude, codex, grok

## Netns

netns multi-agent capture is phased; missing: ip, tcpdump

---

Run: `npm run test:agent-chat-privacy`
