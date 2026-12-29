#!/usr/bin/env bash
# Re-run the saved behavioral matrix scripts against a booted throwaway stack.
# Not a merge gate. A script that stops early does not stop the next one.
# Exits non-zero when a check could not run or a baseline pass now fails.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${CLAWQL_REPO_ROOT:-$(cd "$HERE/../../../../../.." && pwd)}"
export CLAWQL_REPO_ROOT="$ROOT"
export CLAWQL_BEHAVIORAL_RUNTIME="${CLAWQL_BEHAVIORAL_RUNTIME:-$ROOT/.behavioral-staging-runtime}"
export CLAWQL_BEHAVIORAL_EVIDENCE="${CLAWQL_BEHAVIORAL_EVIDENCE:-$ROOT/.behavioral-staging-evidence}"
STAGING_EVIDENCE="$CLAWQL_BEHAVIORAL_EVIDENCE/_staging"
mkdir -p "$STAGING_EVIDENCE"

node "$HERE/run-scripts.mjs"
echo "matrix scripts finished"

node "$HERE/mask-results.mjs" "$CLAWQL_BEHAVIORAL_EVIDENCE"
echo "results $STAGING_EVIDENCE/run-results.json"
node "$HERE/diff-baseline.mjs" \
  "$HERE/baseline/run-results.json" "$STAGING_EVIDENCE/run-results.json" \
  --problems "$STAGING_EVIDENCE/problems.jsonl" --fail-on-regression \
  | tee "$STAGING_EVIDENCE/baseline-diff.md"
