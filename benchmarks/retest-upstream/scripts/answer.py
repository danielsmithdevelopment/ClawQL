"""Answer from retrieved evidence with the shared model and length cap."""
from __future__ import annotations

import json
import re

from llm import chat

SYSTEM = """You answer questions about one long document.
Use only the evidence. If the document does not contain the answer, set not_found to true.
Return JSON only: {"answer": string, "sections": [string], "not_found": boolean}.
Keep the answer short."""


def parse_answer(text: str) -> dict:
    text = text or ""
    match = re.search(r"\{.*\}", text, re.S)
    if not match:
        return {"answer": text.strip(), "sections": [], "not_found": False, "parse_error": True}
    try:
        data = json.loads(match.group(0))
    except json.JSONDecodeError:
        return {"answer": text.strip(), "sections": [], "not_found": False, "parse_error": True}
    return {
        "answer": str(data.get("answer") or ""),
        "sections": data.get("sections") or [],
        "not_found": bool(data.get("not_found")),
        "parse_error": False,
    }


def answer_from_evidence(question: str, evidence: str, max_chars: int = 12000) -> dict:
    clipped = evidence[:max_chars]
    result = chat(
        [
            {"role": "system", "content": SYSTEM},
            {
                "role": "user",
                "content": f"Question: {question}\n\nEvidence:\n{clipped}",
            },
        ]
    )
    parsed = parse_answer(result["message"].get("content") or "")
    parsed.update(
        {
            "elapsed_s": result["elapsed_s"],
            "prompt_tokens": result["prompt_tokens"],
            "completion_tokens": result["completion_tokens"],
            "total_tokens": result["total_tokens"],
            "model": result["model"],
            "evidence_chars": len(clipped),
        }
    )
    return parsed
