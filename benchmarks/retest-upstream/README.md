# Upstream PageIndex and CodeGraph retest

Pilot harness for the 22 Dec 2026 retest plan. This tests the **original** projects:

- [VectifyAI/PageIndex](https://github.com/VectifyAI/PageIndex) pinned at **0.8.13** (latest on 22 Dec 2026; the plan floor was 0.5.1)
- [colbymchenry/codegraph](https://github.com/colbymchenry/codegraph) pinned at **1.6.7**

It does **not** restore ClawQL’s purged TypeScript adaptations, and it does **not** reuse archived questions or scores.

## Order

1. Prove shipped search works on easy questions.
2. Prove the PageIndex pipeline with `--mode flash --no-summary --optimize off`. Do not score answers from a 3B model.
3. Run the real PageIndex pilot with summaries on, using the default local model on a machine that can hold it, or a hosted model.
4. Stop. A person writes and approves the final sets. Pass rules are committed before any counted run.

## Run

```bash
python3 benchmarks/retest-upstream/scripts/run_pilot.py --phase search-proof
# Pipeline proof only. Do not use --phase pilot to score the 3B model.
python /path/to/pageindex/run_pageindex.py --pdf_path doc.pdf --mode flash --no-summary --optimize off
```

Corpus PDFs stay out of git. `corpus/sources.json` records URL, license, and page count.

## What “current search” means here

- **Documents:** ClawQL 8.0 `memory_recall` (vault IDF + vector) plus `read_around`, after the document is Markdown in the vault.
- **Code:** the agent’s normal `grep` / `glob` / `read`. CodeGraph is additive.

## Human gate

Pilot questions and keys in `questions/` are **not** a human pass. Do not treat them as the final 60.
