#!/usr/bin/env bash
# Pack every package that a release publishes, then install and start clawql-mcp from those files.
# Needs `npm ci` and `npm run build` first. Set PACK_DIR to keep the files and test them again, for
# example on another Node version: node scripts/ci/npm-install-check.mjs --packed "$PACK_DIR"
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [[ ! -f dist/server.js ]]; then
  echo "ERROR: dist/ is missing. Run npm run build first." >&2
  exit 1
fi

if [[ -z "${PACK_DIR:-}" ]]; then
  PACK_DIR="$(mktemp -d)"
  trap 'rm -rf "${PACK_DIR}"' EXIT
fi

# npm lists every packed file as a "notice"; keep only real errors.
export npm_config_loglevel=error

node scripts/release/pack-workspace-packages.mjs "${PACK_DIR}" >/dev/null

# --ignore-scripts skips a second full build, so run the packing steps around it here.
node scripts/release/prepack-clawql-mcp.mjs
npm pack --ignore-scripts --pack-destination "${PACK_DIR}" >/dev/null
node scripts/release/postpack-clawql-mcp.mjs

node scripts/ci/npm-install-check.mjs --packed "${PACK_DIR}"
