#!/usr/bin/env python3
"""Prove ripgrep works. A spawn failure must not look like 'no matches'."""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
from pathlib import Path


def rg(pattern: str, root: Path, glob: str | None = None) -> dict:
    binary = shutil.which("rg")
    if not binary:
        return {"ok": False, "error": "rg is not on PATH", "matches": []}
    args = [binary, "-n", "--no-heading", pattern, str(root)]
    if glob:
        args[1:1] = ["-g", glob]
    proc = subprocess.run(args, capture_output=True, text=True)
    if proc.returncode not in (0, 1):
        return {
            "ok": False,
            "error": f"rg exit {proc.returncode}: {proc.stderr.strip() or proc.stdout.strip()}",
            "matches": [],
        }
    lines = [line for line in proc.stdout.splitlines() if line.strip()]
    return {"ok": True, "error": None, "matches": lines[:20], "match_count": len(lines)}


def main() -> int:
    spec = json.loads(Path(sys.argv[1]).read_text())
    rows = []
    failed = False
    for item in spec:
        result = rg(item["pattern"], Path(item["root"]), item.get("glob"))
        found = bool(result.get("match_count"))
        expect = item.get("expect_match", True)
        passed = result["ok"] and (found == expect)
        if not passed:
            failed = True
        rows.append({"id": item["id"], "passed": passed, "result": result})
    print(json.dumps({"ok": not failed, "rows": rows}, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
