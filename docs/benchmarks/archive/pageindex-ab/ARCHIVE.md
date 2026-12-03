# pageindex-ab (removed from tree)

The PageIndex A/B harness was purged from the product in **8.0** and lived here as a
quarantined archive (~28 MB / ~77k LOC). It was deleted from `main` in the
optimization campaign to shrink the checkout; **git history still has the full tree**.

Restore a copy locally:

```bash
git checkout bdb0b5570a028112881be48d954f9acdb0c01c57 -- docs/benchmarks/archive/pageindex-ab
```

Or browse that commit on GitHub. Do **not** cite archived scores as current ClawQL
performance (see claim rules in `AGENTS.md`).

Regression coverage that still matters (TOC / numbered-list / postal-junk) lives in
`packages/clawql-memory/src/recall/read-around.test.ts`.
