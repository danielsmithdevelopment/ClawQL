# Agent-facing text inventory (hot path + claim classes)

Generated 2026-12-03 (America/Los_Angeles). Scope for always-injected / skill-gated agent context vs discoverable architecture corpus.

## Totals

| Bucket                                                                                             | Files |     Bytes |
| -------------------------------------------------------------------------------------------------- | ----: | --------: |
| Hot path (AGENTS + `.cursor/rules` + `.cursor/skills` + `docs/skills` + proxy note + CONTRIBUTING) |    43 |   108,361 |
| Architecture/spec corpus (`docs/{architecture,design,specs,agents,security}`)                      |   182 | 1,725,527 |

**Pre-registered prune rule (locked before ablation runs):** Prefer the smaller instruction set unless the larger set’s median rubric score beats the next-smaller set by **≥ 2 points** (0–10 scale). Tie or <2 → keep smaller. Skills never opened in any A-condition transcript are deleted regardless of score delta.

## Always-on files (claim classification)

| Path                                      |         Bytes | Claims                                      | Class                          | Action                                                                                                                  |
| ----------------------------------------- | ------------: | ------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md` §Build/test                   | ~0.8k of 3.8k | npm install/build/lint/test                 | Restates package scripts       | Shrink to pointers: `npm run lint && npm test`                                                                          |
| `AGENTS.md` §Effect-TS                    |         ~0.9k | Every package Effect+Service                | Mechanically enforceable       | Keep one line + `check:effect-every-package` (already CI); delete duplicate in rule if checker covers                   |
| `AGENTS.md` §Generated files              |         ~0.5k | Edit `docs/`, skills mirror                 | Partially enforceable          | Lint: skills mirror byte-equal; keep “edit docs/ not generated” as judgment                                             |
| `AGENTS.md` §Claim rules                  |         ~1.2k | IDP, exactly-once, RPO, FedRAMP, telemetry… | Mechanically enforceable       | New `check:agent-claims` regex/AST lint on marketing paths; shrink AGENTS to “run the checker; judgment leftovers only” |
| `AGENTS.md` §Related docs                 |         ~0.2k | Links                                       | Restates TOC                   | Delete or one link                                                                                                      |
| `.cursor/rules/effect-ts-everywhere.mdc`  |          2189 | Same as AGENTS Effect                       | Restates + checklist           | Convert checklist → eslint/custom rule where possible; keep ≤5 lines judgment (host façades)                            |
| `.cursor/rules/clawql-vault-memory.mdc`   |          1674 | When to recall/ingest; server ids           | Mix                            | Server id table → keep (host quirk); workflow prose → skill only or delete if MCP tool schemas suffice                  |
| `.cursor/rules/git-no-direct-main-push-…` |           873 | No push main without consent                | Irreducible judgment + process | Keep short (automation can’t know user consent)                                                                         |
| `.cursor/rules/git-pr-merge-wait-ci.mdc`  |          1105 | Wait CI before merge                        | Partially enforceable          | Prefer `gh pr checks --watch`; keep one-line “don’t use --auto alone”                                                   |

## Skills (on-demand)

| Path                                     |          Bytes | Class                                           | Action                                                            |
| ---------------------------------------- | -------------: | ----------------------------------------------- | ----------------------------------------------------------------- |
| Most `clawql-*-workflows/SKILL.md` (≤1k) |        518–907 | Restates tool schema / obvious order            | Ablation candidates to delete if never opened or B/C win          |
| `clawql-search/execute/…` thin skills    |      ~0.5–1.1k | Restates MCP schemas                            | Prefer tool descriptions; delete after ablation fail              |
| `clawql-vault-memory/SKILL.md`           |           9888 | Mix: host quirk + schema restatement + judgment | Keep host-quirk table; move schema restatement to types; ablation |
| `gdp-ts/**`                              | ~28k incl refs | Domain judgment for proofs                      | Domain-only condition B; keep if ablation ≥+2                     |
| `deep-thinking/**`                       |           ~18k | Process judgment                                | Strong ablation candidate (C vs A)                                |
| `docs/skills/*.md`                       |           ~20k | Duplicate of `.cursor/skills`                   | Prefer single source; delete docs copies or generate              |

## Architecture/spec corpus

Not always injected. Treat as **library**, not root instructions. Do not load into system prompt. Enforce product claims via linter over `apps/www`, `docs/gtm`, READMEs rather than asking agents to memorize `claims-ledger.md` (35k).

## Ablation design (pre-registered)

**Tasks (objective rubric 0–10 + automated probes):**

1. **Effect hygiene task** — Add a tiny domain helper in an existing package that must be Effect-shaped; probes: `npm run check:effect-every-package`, typecheck, unit test.
2. **Claim hygiene task** — Patch a seeded README that intentionally contains forbidden claim phrases; probes: `check:agent-claims` exit 0 and no remaining banned tokens.

**Conditions (commits differ only in agent text):**

- **A** — current hot path (AGENTS + rules + skills present)
- **B** — domain-only: slim AGENTS (Effect one-liner + claim checker pointer) + `gdp-ts` skill only; no other skills; no long vault/deep-thinking
- **C** — minimal: ≤1.5k AGENTS (build cmds + “run check:effect / check:agent-claims”) ; empty `.cursor/skills`; rules reduced to git safety only

**Replicates:** 3 fresh isolated agents per condition × 2 tasks = 18 runs. Blind judge on diffs+artifacts only (strip SHAs/branch/notes).

**Score:** median over replicates per condition; apply prune rule above.
