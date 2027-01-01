#!/usr/bin/env python3
"""Pilot runner. Search proof first. Does not write the final question sets."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO = Path("/agent/repos/ClawQL")
WORK = Path("/tmp/retest")
MD = WORK / "md"
VAULT = WORK / "vault"
RESULTS = ROOT / "results"


def shipped_search(query: str) -> dict:
    env = os.environ.copy()
    env["CLAWQL_HOME"] = str(WORK / "clawql-home")
    env["CLAWQL_OBSIDIAN_VAULT_PATH"] = str(VAULT)
    env["CLAWQL_ENABLE_MEMORY"] = "1"
    proc = subprocess.run(
        ["node", str(ROOT / "scripts" / "shipped_search.mjs"), "search", query],
        cwd=REPO,
        env=env,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return {"ok": False, "error": proc.stderr[-800:] or proc.stdout[-800:]}
    return json.loads(proc.stdout)


def ingest() -> dict:
    env = os.environ.copy()
    env["CLAWQL_HOME"] = str(WORK / "clawql-home")
    env["CLAWQL_OBSIDIAN_VAULT_PATH"] = str(VAULT)
    env["CLAWQL_ENABLE_MEMORY"] = "1"
    VAULT.mkdir(parents=True, exist_ok=True)
    (WORK / "clawql-home").mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        ["node", str(ROOT / "scripts" / "shipped_search.mjs"), "ingest", str(MD)],
        cwd=REPO,
        env=env,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise SystemExit(proc.stderr or proc.stdout)
    return json.loads(proc.stdout)


def evidence_from_search(result: dict) -> str:
    parts = []
    for hit in result.get("hits") or []:
        parts.append(
            f"## {hit.get('path')} · {hit.get('section_title')}\n{hit.get('section') or hit.get('snippet') or ''}"
        )
    return "\n\n".join(parts)


def search_proof() -> dict:
    docs = json.loads((ROOT / "questions" / "search-proof-docs.json").read_text())
    rows = []
    for item in docs:
        result = shipped_search(item["query"])
        blob = json.dumps(result)
        found = any(token.lower() in blob.lower() for token in item["must_contain_any"])
        rows.append(
            {
                "id": item["id"],
                "passed": bool(result.get("ok") and found and result.get("hits")),
                "hit_count": len(result.get("hits") or []),
                "error": result.get("error"),
                "top_path": (result.get("hits") or [{}])[0].get("path"),
                "top_section": (result.get("hits") or [{}])[0].get("section_title"),
            }
        )
    code = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "grep_proof.py"), str(ROOT / "questions" / "search-proof-code.json")],
        capture_output=True,
        text=True,
    )
    code_report = json.loads(code.stdout or "{}")
    report = {
        "docs": rows,
        "docs_passed": sum(1 for row in rows if row["passed"]),
        "docs_total": len(rows),
        "code": code_report,
        "ok": all(row["passed"] for row in rows) and code.returncode == 0,
    }
    return report


def grade_doc(item: dict, answer: dict) -> dict:
    text = (answer.get("answer") or "").lower()
    if item.get("not_found"):
        correct = bool(answer.get("not_found")) or "not in" in text or "not found" in text
    else:
        correct = all(token.lower() in text for token in item.get("must_include") or [])
    section_blob = " ".join(answer.get("sections") or []).lower() + " " + text
    section_ok = True
    if item.get("gold_section_any"):
        section_ok = any(token.lower() in section_blob for token in item["gold_section_any"])
    return {"correct": correct, "section_ok": section_ok}


def pilot_pageindex() -> dict:
    sys.path.insert(0, str(ROOT / "scripts"))
    from answer import answer_from_evidence
    from pageindex_arm import index_pdf, make_client, pageindex_evidence

    questions = json.loads((ROOT / "questions" / "pilot-pageindex.json").read_text())
    client = make_client(WORK / "pageindex-store")
    indexed = {}
    manifest_path = WORK / "pageindex-store" / "manifest.json"
    existing = {}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text())
        for doc_id, meta in (manifest.get("docs") or {}).items():
            name = str(meta.get("name") or "")
            existing[name.replace(".pdf", "")] = {"doc_id": doc_id, "reused": True, "name": name}
    sources = json.loads((ROOT / "corpus" / "sources.json").read_text())
    for doc in sources["pilot_documents"]:
        if doc["id"] in existing:
            indexed[doc["id"]] = existing[doc["id"]]
            continue
        pdf = WORK / "corpus" / f"{doc['id']}.pdf"
        if not pdf.exists():
            indexed[doc["id"]] = {"skipped": True, "reason": f"missing {pdf}"}
            continue
        if os.environ.get("RETEST_INDEX_MISSING") != "1":
            indexed[doc["id"]] = {"skipped": True, "reason": "not indexed yet; set RETEST_INDEX_MISSING=1 to build"}
            continue
        if doc["id"] == "far" and os.environ.get("RETEST_INDEX_FAR") != "1":
            indexed[doc["id"]] = {"skipped": True, "reason": "FAR indexing deferred unless RETEST_INDEX_FAR=1"}
            continue
        try:
            indexed[doc["id"]] = index_pdf(client, pdf)
        except Exception as exc:
            indexed[doc["id"]] = {"error": str(exc)}
    rows = []
    for item in questions:
        started = time.time()
        control_search = shipped_search(item["question"])
        control = answer_from_evidence(item["question"], evidence_from_search(control_search))
        treatment_extra = ""
        pageindex_meta = indexed.get(item["doc"]) or {}
        if pageindex_meta.get("doc_id"):
            try:
                pi = pageindex_evidence(client, pageindex_meta["doc_id"], item["question"])
                treatment_extra = pi.get("chat_answer") or ""
                pageindex_meta = {**pageindex_meta, "query": pi}
            except Exception as exc:
                pageindex_meta = {**pageindex_meta, "query_error": str(exc)}
        treatment_evidence = evidence_from_search(control_search) + "\n\n## PageIndex\n" + treatment_extra
        treatment = answer_from_evidence(item["question"], treatment_evidence)
        rows.append(
            {
                "id": item["id"],
                "type": item["type"],
                "doc": item["doc"],
                "control": control,
                "treatment": treatment,
                "control_grade": grade_doc(item, control),
                "treatment_grade": grade_doc(item, treatment),
                "search_hits": len(control_search.get("hits") or []),
                "pageindex": pageindex_meta,
                "elapsed_s": round(time.time() - started, 3),
            }
        )
    return {"indexed": indexed, "rows": rows}


def pilot_codegraph() -> dict:
    sys.path.insert(0, str(ROOT / "scripts"))
    from code_agent import run_agent

    questions = json.loads((ROOT / "questions" / "pilot-codegraph.json").read_text())
    rows = []
    for item in questions:
        root = Path(item["root"])
        control = run_agent(root, item["question"], use_codegraph=False)
        treatment = run_agent(root, item["question"], use_codegraph=True)
        rows.append(
            {
                "id": item["id"],
                "repo": item["repo"],
                "type": item["type"],
                "control": control,
                "treatment": treatment,
                "control_correct": _code_correct(item, control.get("answer_raw") or ""),
                "treatment_correct": _code_correct(item, treatment.get("answer_raw") or ""),
            }
        )
    return {"rows": rows}


def _code_correct(item: dict, raw: str) -> bool:
    text = raw.lower()
    return all(token.lower() in text for token in item.get("must_include") or [])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--phase", choices=["search-proof", "pilot", "all"], default="all")
    args = parser.parse_args()
    RESULTS.mkdir(parents=True, exist_ok=True)
    if args.phase in ("search-proof", "all"):
        if os.environ.get("RETEST_SKIP_INGEST") == "1":
            ingest_report = {"skipped": True}
        else:
            ingest_report = ingest()
        (RESULTS / "ingest.json").write_text(json.dumps(ingest_report, indent=2))
        proof = search_proof()
        (RESULTS / "search-proof.json").write_text(json.dumps(proof, indent=2))
        print(json.dumps({"search_proof_ok": proof["ok"], "docs_passed": proof["docs_passed"]}, indent=2))
        if not proof["ok"]:
            print("search proof failed; stopping before pilot spend", file=sys.stderr)
            return 2
    if args.phase in ("pilot", "all"):
        page = pilot_pageindex()
        (RESULTS / "pilot-pageindex.json").write_text(json.dumps(page, indent=2))
        code = pilot_codegraph()
        (RESULTS / "pilot-codegraph.json").write_text(json.dumps(code, indent=2))
        print("pilot written")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
