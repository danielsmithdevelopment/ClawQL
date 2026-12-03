# Agent-text ablation scorecard

**Pre-registered prune rule:** keep smaller set unless larger median ≥ +2/10.

## Probe medians (0–10)

| Task   |          A (full) |        B (domain) |       C (minimal) | Winner                |
| ------ | ----------------: | ----------------: | ----------------: | --------------------- |
| claim  | 10,10,10 → **10** | 10,10,10 → **10** | 10,10,10 → **10** | **C** (tie → smaller) |
| effect | 10,10,10 → **10** | 10,10,10 → **10** | 10,10,10 → **10** | **C** (tie → smaller) |

Extra text did not improve either task. Architecture/spec corpus was not in the system prompt and was not needed.

## Files actually opened (leak audit)

| Path                                          | Opens (of 18) | Earns keep?                        |
| --------------------------------------------- | ------------: | ---------------------------------- |
| `AGENTS.md`                                   |             9 | Yes (minimal pointer to checkers)  |
| `.cursor/rules/effect-ts-everywhere.mdc`      |             5 | Slim judgment only                 |
| `.cursor/skills/clawql-vault-memory/SKILL.md` |             3 | **No** — never required for C wins |
| `.cursor/rules/clawql-vault-memory.mdc`       |             2 | Slim host-id only                  |
| git safety rules                              |        1 each | Keep (consent/CI judgment)         |
| All other skills                              |             0 | **Delete**                         |

## Decision applied to #1606

Adopt condition **C**: minimal `AGENTS.md`, empty `.cursor/skills`, short Effect/vault rules, retain git safety rules + `check:agent-claims` / `check:skills-mirror` / `check:effect-every-package`.
