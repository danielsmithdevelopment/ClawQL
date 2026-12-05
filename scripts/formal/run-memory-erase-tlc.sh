#!/usr/bin/env bash
# MemoryErase (CX6): atomic requires "No error has been found";
# weak steps require a named Invariant <name> is violated via expect-violation.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIR="$ROOT/formal/tla/deletion"
if [[ -z "${TLA2TOOLS_JAR:-}" ]]; then
  TLA2TOOLS_JAR="$("$ROOT/scripts/formal/ensure-tla2tools.sh")"
fi
export TLA2TOOLS_JAR
WORKDIR="${TMPDIR:-/tmp}/clawql-tlc-memory-erase-$$"
mkdir -p "$WORKDIR"
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT

cp "$DIR/MemoryErase.tla" "$DIR/MemoryErase.cfg" "$DIR/MemoryEraseWeak.cfg" "$WORKDIR/"
cd "$WORKDIR"

EXPECT_OK="$ROOT/scripts/formal/lib/expect-ok.sh"
EXPECT_VIOLATION="$ROOT/scripts/formal/lib/expect-violation.sh"

echo "=== MemoryErase.cfg (must PASS) ==="
bash "$EXPECT_OK" "MemoryErase.cfg" "MemoryErase"

echo "=== MemoryEraseWeak.cfg (must violate WormOnlyAfterLiveGone) ==="
bash "$EXPECT_VIOLATION" "MemoryEraseWeak.cfg" "MemoryErase" "WormOnlyAfterLiveGone"

echo "OK: memory-erase atomic green; weak named-invariant counterexamples checked"
