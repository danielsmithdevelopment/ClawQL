#!/usr/bin/env bash
# Exit 0 when a change touches shared state storage, so CI should also run the
# whole test suites with state in Postgres.
#
#   git diff --name-only BASE...HEAD | bash scripts/ci/touches-state-storage.sh BASE
#
# Reads changed paths on stdin. A path counts when it is code that names a state
# helper, before or after the change, or part of the Postgres test mode. Reading
# the code instead of keeping a path list means a new store is covered at once.
set -euo pipefail

base="$1"
head="${2:-HEAD}"

# File helpers, Postgres helpers, and the switches that choose between them.
helpers='JsonObjectFile|updateJsonObject|PostgresJson|[sS]tateDatabaseUrl|STATE_(SYSTEM_)?DATABASE|Postgres(AuditChain|RateLimit|Document|PreviewFrame)|VaultErasureRecord|Erasure(Deny|Tombstone)Record|postgres-state/'

code=()
while IFS= read -r file; do
  case "$file" in
    scripts/testing/postgres-state/* | scripts/ci/*state-storage* | scripts/ci/postgres-suites* | \
      .github/workflows/postgres-suites.yml | *vitest.postgres.config.mjs)
      echo "state storage: $file"
      exit 0
      ;;
    src/*.ts | src/*.tsx | packages/*.ts | apps/dashboard/*.ts | apps/dashboard/*.tsx | apps/dashboard/*.mjs)
      code+=("$file")
      ;;
  esac
done
[ "${#code[@]}" -gt 0 ] || exit 1

for commit in "$base" "$head"; do
  if found="$(git --literal-pathspecs grep -lE "$helpers" "$commit" -- "${code[@]}")"; then
    echo "state storage: ${found//$'\n'/ }"
    exit 0
  fi
done
exit 1
