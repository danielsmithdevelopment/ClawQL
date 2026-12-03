# 30-module security curriculum sources

Markdown bodies + manifest that generate [`../security-best-practices-series/`](../security-best-practices-series/README.md). This is not MCP tooling; site route `/tools` is the MCP tool catalog.

## Layout

| Path                               | Purpose                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `manifest.json`                    | Titles, slugs, tags, `part` / `description`                                                                   |
| `bodies/NN.md`                     | Module body (no frontmatter)                                                                                  |
| `extract-bodies-from-monolith.mjs` | Split the **full** monolith into `bodies/` (monolith on `main` is a stub — restore from git first; see below) |
| `build-modules.mjs`                | Write `docs/security/security-best-practices-series/NN-<slug>.md`                                             |

## Workflow

Prefer editing `bodies/` directly. The monolith under `docs/security/archive/security-guide-series.md` is an **archive stub** on `main`; restore before extracting:

```bash
git checkout 3d7ac2138b14e655e4cb16f6c9a861edbba3d180 -- docs/security/archive/security-guide-series.md
node docs/security/security-curriculum-v30/extract-bodies-from-monolith.mjs   # optional
node docs/security/security-curriculum-v30/build-modules.mjs
cd apps/docs && node scripts/sync-security-training-modules.mjs
```

Website routes: `/security/best-practices/<slug>`.
