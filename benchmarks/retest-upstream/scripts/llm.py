"""OpenAI-compatible chat helper with token accounting."""
from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request


def chat(messages, tools=None, model=None, base_url=None, timeout=180):
    base = (base_url or os.environ.get("RETEST_BASE_URL") or "http://127.0.0.1:11434/v1").rstrip("/")
    model = model or os.environ.get("RETEST_MODEL") or "qwen2.5:3b"
    payload = {
        "model": model,
        "messages": messages,
        "temperature": 0,
    }
    if tools:
        payload["tools"] = tools
        payload["tool_choice"] = "auto"
    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        f"{base}/chat/completions",
        data=data,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {os.environ.get('RETEST_API_KEY', 'local')}",
        },
        method="POST",
    )
    started = time.time()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode(errors="replace")
        raise RuntimeError(f"chat HTTP {exc.code}: {detail[:500]}") from exc
    usage = body.get("usage") or {}
    choice = (body.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    return {
        "message": message,
        "elapsed_s": round(time.time() - started, 3),
        "prompt_tokens": usage.get("prompt_tokens"),
        "completion_tokens": usage.get("completion_tokens"),
        "total_tokens": usage.get("total_tokens"),
        "raw_usage": usage,
        "model": model,
    }
