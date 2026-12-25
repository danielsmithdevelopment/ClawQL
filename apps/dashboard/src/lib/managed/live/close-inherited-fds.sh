#!/usr/bin/env bash
# Close descriptors inherited from a Vitest worker before starting Node.
# A child that keeps those descriptors can break the suite runner.
set -euo pipefail
if [[ -d "/proc/$$/fd" ]]; then
  for fd_path in /proc/$$/fd/*; do
    fd="${fd_path##*/}"
    if [[ "$fd" =~ ^[0-9]+$ ]] && (( fd > 2 )); then
      eval "exec ${fd}>&-" || true
    fi
  done
fi
exec "$@"
