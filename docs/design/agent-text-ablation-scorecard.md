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

## Decision applied to #1606 (amended after review)

- Keep CI checkers + slim Effect/vault/git rules; drop only **dev** skills (`gdp-ts`, `deep-thinking`).
- **Restore** user-facing `clawql-*` skills under authoritative `skills/product/` (mirrored to `apps/docs/public/.well-known/agent-skills/`). Dev prune of `.cursor/skills` must never touch that tree.
- Restore a short **rules no check can fully enforce** section in `AGENTS.md`; expand `check:agent-claims` (hashed ontology-product tokens, IdP∩IDP, production deployments, quantum-safe, proved outside `formal/`).
- Ceiling-effect ablation (all 10s) does **not** justify deleting judgment rules; harder probes are future work.
