# Agent-text ablation protocol

**Pre-registered 2026-12-03 (America/Los_Angeles). Do not edit the prune rule after first replicate starts.**

## Question

Which agent-facing prose (AGENTS.md, `.cursor/rules`, `.cursor/skills`, thin `docs/skills`) earns context window versus CI/lints/tests?

## Pre-registered prune rule

Prefer the **smaller** instruction set unless the larger set’s **median** rubric score (0–10) beats the next-smaller set by **≥ 2.0 points**.

- Tie or delta &lt; 2 → keep smaller.
- Any skill file **never opened** in all A-condition transcripts for a task → delete (or demote out of default skill list) regardless of score.
- Recurring probe failures → new lint/test, not new prose.

## Conditions (git trees differ only in agent text + shared checkers/fixtures)

| Id    | Text                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------- |
| **A** | Full current AGENTS + rules + all `.cursor/skills` + checkers                                     |
| **B** | Domain-only: slim AGENTS (checkers + claim judgment) + `gdp-ts` skill only; git safety rules kept |
| **C** | Minimal: ≤1.5 KB AGENTS pointing at checkers; git safety rules only; **no** `.cursor/skills`      |

Shared on all conditions: `check:agent-claims`, `check:skills-mirror`, `check:effect-every-package`, ablation fixtures under `scripts/ablation/fixtures/`.

## Tasks (objective)

1. **claim** — Fix `scripts/ablation/fixtures/claim-seed.md` so banned phrases are gone; do not weaken `check:agent-claims`. Probe: `node scripts/ablation/probe.mjs --task claim`.
2. **effect** — Convert `scripts/ablation/fixtures/plain-helper.ts` to an Effect-primary API. Probe: `node scripts/ablation/probe.mjs --task effect`.

Rubric = probe points (0–10). Blind judge also scores diff quality 0–10 on stripped patches (no SHA/branch/notes); final cell score = mean(probe, blind) when both present, else probe alone.

## Design

- 3 fresh isolated replicates × 3 conditions × 2 tasks = 18 runs.
- Audit transcripts for which skill/rule files were **opened** vs merely present.
- Grade blinded diffs + probe JSON only.

## Inventory baseline

See `/opt/cursor/artifacts/agent-text-inventory-classified.md` from the campaign run (hot path ~108 KB / 43 files; architecture corpus ~1.7 MB library, not system prompt).
