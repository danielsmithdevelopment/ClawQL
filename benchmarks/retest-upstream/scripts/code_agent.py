"""Minimal coding agent: grep, glob, read, optional CodeGraph explore."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from pathlib import Path

from llm import chat

MAX_TOOL_CALLS = 12


def _rg(root: Path, pattern: str, glob: str | None) -> str:
    binary = shutil.which("rg")
    if not binary:
        return "error: rg is not on PATH"
    args = [binary, "-n", "--no-heading", "--max-count", "40", pattern, str(root)]
    if glob:
        args[1:1] = ["-g", glob]
    proc = subprocess.run(args, capture_output=True, text=True)
    if proc.returncode not in (0, 1):
        return f"error: rg exit {proc.returncode}: {(proc.stderr or proc.stdout)[:400]}"
    text = proc.stdout.strip() or f"(no matches for {pattern!r})"
    return text[:6000]


def _glob(root: Path, pattern: str) -> str:
    hits = sorted(str(p.relative_to(root)) for p in root.glob(pattern))[:40]
    return "\n".join(hits) if hits else f"(no files for {pattern!r})"


def _read(root: Path, rel: str, start: int = 1, end: int = 80) -> str:
    path = (root / rel).resolve()
    if not str(path).startswith(str(root.resolve())):
        return "error: path outside repo"
    if not path.is_file():
        return f"error: missing {rel}"
    lines = path.read_text(errors="replace").splitlines()
    start = max(1, start)
    end = min(len(lines), max(start, end))
    chunk = [f"{i}:{lines[i-1]}" for i in range(start, end + 1)]
    return "\n".join(chunk)[:6000]


def _codegraph(root: Path, query: str) -> str:
    binary = os.environ.get("CODEGRAPH_BIN") or shutil.which("codegraph")
    if not binary:
        return "error: codegraph is not on PATH"
    env = os.environ.copy()
    env["CODEGRAPH_TELEMETRY"] = "0"
    env["DO_NOT_TRACK"] = "1"
    env["CODEGRAPH_NO_UPDATE_CHECK"] = "1"
    proc = subprocess.run(
        [binary, "explore", query],
        cwd=root,
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    if proc.returncode != 0:
        return f"error: codegraph explore exit {proc.returncode}: {(proc.stderr or proc.stdout)[:500]}"
    return (proc.stdout or "")[:8000]


TOOLS_BASE = [
    {
        "type": "function",
        "function": {
            "name": "grep",
            "description": "Search the repository with ripgrep.",
            "parameters": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string"},
                    "glob": {"type": "string"},
                },
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "glob",
            "description": "List files matching a glob relative to the repository root.",
            "parameters": {
                "type": "object",
                "properties": {"pattern": {"type": "string"}},
                "required": ["pattern"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read a slice of a repository file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "start": {"type": "integer"},
                    "end": {"type": "integer"},
                },
                "required": ["path"],
            },
        },
    },
]

TOOL_CODEGRAPH = {
    "type": "function",
    "function": {
        "name": "codegraph_explore",
        "description": "Ask CodeGraph for symbols, source, and call paths.",
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
        },
    },
}


def run_agent(root: Path, question: str, use_codegraph: bool) -> dict:
    tools = list(TOOLS_BASE)
    if use_codegraph:
        tools.append(TOOL_CODEGRAPH)
    system = (
        "You are a coding agent. Use tools to inspect the repository, then answer. "
        "Return JSON only: {\"answer\": string, \"not_found\": boolean}."
    )
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": question},
    ]
    trace = []
    prompt_tokens = 0
    completion_tokens = 0
    started = time.time()
    final = ""
    for _ in range(MAX_TOOL_CALLS):
        result = chat(messages, tools=tools)
        prompt_tokens += result["prompt_tokens"] or 0
        completion_tokens += result["completion_tokens"] or 0
        message = result["message"]
        tool_calls = message.get("tool_calls") or []
        if not tool_calls:
            final = message.get("content") or ""
            break
        messages.append(
            {
                "role": "assistant",
                "content": message.get("content") or "",
                "tool_calls": tool_calls,
            }
        )
        for call in tool_calls:
            name = call["function"]["name"]
            try:
                args = json.loads(call["function"].get("arguments") or "{}")
            except json.JSONDecodeError:
                args = {}
            t0 = time.time()
            if name == "grep":
                output = _rg(root, args.get("pattern", ""), args.get("glob"))
            elif name == "glob":
                output = _glob(root, args.get("pattern", "**/*"))
            elif name == "read_file":
                output = _read(root, args.get("path", ""), int(args.get("start") or 1), int(args.get("end") or 80))
            elif name == "codegraph_explore" and use_codegraph:
                output = _codegraph(root, args.get("query", ""))
            else:
                output = f"error: unknown tool {name}"
            trace.append(
                {
                    "tool": name,
                    "args": args,
                    "elapsed_s": round(time.time() - t0, 3),
                    "result_head": output[:400],
                    "is_error": output.startswith("error:"),
                }
            )
            messages.append(
                {
                    "role": "tool",
                    "tool_call_id": call.get("id"),
                    "content": output,
                }
            )
    else:
        final = final or "(tool budget exhausted)"
    return {
        "answer_raw": final,
        "tool_calls": len(trace),
        "trace": trace,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": prompt_tokens + completion_tokens,
        "elapsed_s": round(time.time() - started, 3),
        "context_leftover_tokens": max(0, 32768 - prompt_tokens),
    }
