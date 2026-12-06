#!/usr/bin/env bash
# Build apps/docs-astro and deploy to Cloudflare Pages (preview project).
#
# This does NOT attach docs.clawql.com. Production remains the OpenNext Worker
# (`clawql-docs`) until an explicit ops DNS / custom-domain flip.
#
# Auth:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
#
# Optional:
#   CLAWQL_DOCS_ASTRO_PAGES_PROJECT  (default: clawql-docs-astro)
#   CLAWQL_DOCS_ASTRO_PAGES_BRANCH   (default: main)
#   PUBLIC_SITE_URL                 (default: https://docs.clawql.com for discovery URLs)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

PROJECT_NAME="${CLAWQL_DOCS_ASTRO_PAGES_PROJECT:-clawql-docs-astro}"
PRODUCTION_BRANCH="${CLAWQL_DOCS_ASTRO_PAGES_BRANCH:-main}"
export CLAWQL_LANDING_PAGES_PROJECT="$PROJECT_NAME"
export CLAWQL_LANDING_PAGES_BRANCH="$PRODUCTION_BRANCH"
export PUBLIC_SITE_URL="${PUBLIC_SITE_URL:-https://docs.clawql.com}"

if [[ -z "${CLOUDFLARE_API_TOKEN:-}" || -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
  echo "ERROR: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required."
  exit 1
fi

echo "==> Ensuring Cloudflare Pages project exists: ${PROJECT_NAME}"
bash scripts/deploy/ensure-cloudflare-pages-project.sh

echo "==> Installing apps/docs-astro deps"
npm ci --prefix apps/docs-astro

echo "==> Building apps/docs-astro (static + well-known + agent-markdown)"
npm run build --prefix apps/docs-astro

echo "==> Verifying Pages Functions + discovery assets"
test -f apps/docs-astro/functions/'[[path]].ts'
test -f apps/docs-astro/functions/_middleware.ts
test -f apps/docs-astro/dist/agent-markdown.json
test -f apps/docs-astro/dist/auth.md
test -f apps/docs-astro/dist/openapi.json
test -f apps/docs-astro/dist/api/health
test -f apps/docs-astro/dist/.well-known/mcp/server-card.json
test -f apps/docs-astro/dist/.well-known/oauth-protected-resource

echo "==> Deploying dist/ + functions/ to Pages project ${PROJECT_NAME}"
# Run from apps/docs-astro so sibling functions/ is bundled with dist/.
(
  cd apps/docs-astro
  npx --yes wrangler@4 pages deploy dist \
    --project-name="$PROJECT_NAME" \
    --branch="$PRODUCTION_BRANCH"
)

echo "Deployed Astro docs preview to Cloudflare Pages project: ${PROJECT_NAME}"
echo "NOTE: docs.clawql.com is NOT attached by this script. Keep deploy-docs.yml / clawql-docs Worker until the ops flip."
