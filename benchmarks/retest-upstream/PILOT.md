# Pilot status, 22 Dec 2026

This is a pipeline and search-proof report. It is not a scored pilot.

## Stop rules followed

- Plain search was proved before any model spend. Document recall passed 5/5 easy lookups. Ripgrep passed on ClawQL and PostgreSQL.
- The 3B model is not used to score PageIndex or CodeGraph answers.
- The real PageIndex pilot, with summaries on, still needs ClawQL's default local model on a machine that can hold it, or a hosted model. This VM cannot hold Qwen4-35B-A3B, and no hosted key is present.

## PageIndex

The summary index of the 142-page IRS booklet later finished and saved after 4090.8 seconds. That run is not scored.

Pipeline proof, with no model:

```bash
python run_pageindex.py --pdf_path irs-p17-2025.pdf --mode flash --no-summary --optimize off
```

That built 767 nodes and 0 summaries in 36 seconds. The standard-deduction part resolved to pages 94-108, and page 94 contains that chapter text.

The scanned copy had no text layer. OCRmyPDF produced a 142-page searchable PDF. The same no-summary command indexed that PDF in 17 seconds: 129 nodes, 0 summaries.

## CodeGraph

Indexes: ClawQL 4,343 files in 49.8s; PostgreSQL 2,589 files in 64s.

After an edit, `codegraph explore` returned the new source and said the file had changed since the last sync.

Telemetry default on a clean home is enabled. After `codegraph telemetry off`, a run with outbound traffic blocked made 0 `AF_INET` connects and still indexed and explored. A later init with the network available and telemetry off also made 0 `AF_INET` connects. `CODEGRAPH_NO_UPDATE_CHECK=1` was set for that capture.

## Not done

- No scored 10-question pilot.
- No final question set.
- No human pass.
- Pass rules are not frozen yet.
