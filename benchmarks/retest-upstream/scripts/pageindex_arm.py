"""Original PageIndex local client pointed at the local OpenAI-compatible model."""
from __future__ import annotations

import os
import time
from pathlib import Path

from pageindex import PageIndexClient


def make_client(storage: Path) -> PageIndexClient:
    model = os.environ.get("RETEST_PAGEINDEX_MODEL") or "openai/qwen2.5:3b"
    base = os.environ.get("RETEST_BASE_URL") or "http://127.0.0.1:11434/v1"
    backend = {"base_url": base, "api_key": os.environ.get("RETEST_API_KEY", "local")}
    storage.mkdir(parents=True, exist_ok=True)
    return PageIndexClient(
        index_model=model,
        chat_model=model,
        index_backend=backend,
        chat_backend=backend,
        storage_path=str(storage),
        summary_concurrency=1,
    )


def index_pdf(client: PageIndexClient, pdf: Path) -> dict:
    started = time.time()
    submitted = client.submit_document(str(pdf))
    return {
        "doc_id": submitted.get("doc_id"),
        "elapsed_s": round(time.time() - started, 3),
        "keys": sorted(submitted),
    }


def pageindex_evidence(client: PageIndexClient, doc_id: str, question: str) -> dict:
    started = time.time()
    answer = client.chat(question, doc_id=doc_id)
    structure = client.get_document_structure(doc_id)
    return {
        "chat_answer": answer if isinstance(answer, str) else str(answer),
        "structure_titles": _titles(structure)[:40],
        "elapsed_s": round(time.time() - started, 3),
    }


def _titles(node, acc=None):
    acc = acc if acc is not None else []
    if isinstance(node, dict):
        title = node.get("title")
        if title:
            acc.append(str(title))
        for child in node.get("nodes") or node.get("structure") or []:
            _titles(child, acc)
    elif isinstance(node, list):
        for child in node:
            _titles(child, acc)
    return acc
