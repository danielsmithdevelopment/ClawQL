#!/usr/bin/env bash
# Re-run the saved behavioral matrix scripts against a booted throwaway stack.
# Not a merge gate. Order matches the Dec 16, 2026 run.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${CLAWQL_REPO_ROOT:-$(cd "$HERE/../../../../../.." && pwd)}"
export CLAWQL_REPO_ROOT="$ROOT"
export CLAWQL_BEHAVIORAL_RUNTIME="${CLAWQL_BEHAVIORAL_RUNTIME:-$ROOT/.behavioral-staging-runtime}"
export CLAWQL_BEHAVIORAL_EVIDENCE="${CLAWQL_BEHAVIORAL_EVIDENCE:-$ROOT/.behavioral-staging-evidence}"
mkdir -p "$CLAWQL_BEHAVIORAL_EVIDENCE/_staging" "$CLAWQL_BEHAVIORAL_EVIDENCE/witness-reports"

run() {
  echo "== $* =="
  node "$@"
}

run "$HERE/run-matrix.mjs"
run "$HERE/continue-matrix.mjs"
run "$HERE/expand-runnable.mjs"
run "$HERE/fourth-pass.mjs"
run "$HERE/remainder-matrix.mjs"
run "$HERE/remainder2.mjs"
run "$HERE/remainder3.mjs"
run "$HERE/remainder4.mjs"
run "$HERE/remainder5.mjs"
run "$HERE/remainder6.mjs"
run "$HERE/ops09-load.mjs"
run "$HERE/passkey-probe.mjs"
run "$HERE/witnesses/deletion/run.mjs"
run "$HERE/witnesses/deletion/witness.mjs"
run "$HERE/witnesses/deletion/followup.mjs"
run "$HERE/witnesses/deletion/del08-invite.mjs"
run "$HERE/witnesses/recovery/witness-live.mjs"
run "$HERE/witnesses/pk09-pk10-probe.mjs"
run "$HERE/witnesses/pk09-pk10-followup.mjs"
run "$HERE/witnesses/pk10-screenshot.mjs"
run "$HERE/witnesses/vlt08/witness.mjs"
run "$HERE/witnesses/policy-ifc-witness.mjs"
run "$HERE/witnesses/policy-ifc-witness2.mjs"
run "$HERE/witnesses/rewitness-four-live.mjs"
run "$HERE/witnesses/rewitness-four-followup.mjs"
run "$HERE/witnesses/deferred/witness-live.mjs"
run "$HERE/witnesses/deferred/witness-followup.mjs"
run "$HERE/witnesses/deferred/witness-vlt20.mjs"

echo "matrix scripts finished"
node "$HERE/mask-results.mjs" "$CLAWQL_BEHAVIORAL_EVIDENCE"
echo "results $CLAWQL_BEHAVIORAL_EVIDENCE/_staging/run-results.json"
node "$HERE/diff-baseline.mjs" "$HERE/baseline/run-results.json" "$CLAWQL_BEHAVIORAL_EVIDENCE/_staging/run-results.json" \
  | tee "$CLAWQL_BEHAVIORAL_EVIDENCE/_staging/baseline-diff.md"
echo "Last saved baseline: $HERE/baseline/run-results.json"
echo "VLT-21, VLT-22, and VLT-23 are in the plan and are not covered by these scripts yet."
