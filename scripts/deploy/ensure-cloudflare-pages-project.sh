#!/usr/bin/env bash
# Ensure a Cloudflare Pages project exists before wrangler pages deploy.
#
# Auth (same as deploy-docs / landing-page workflow):
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
#
# Optional:
#   CLAWQL_LANDING_PAGES_PROJECT   (default: clawql-website)
#   CLAWQL_LANDING_PAGES_BRANCH    (default: main)
#
# Prefers a single-project GET over `wrangler pages project list` (which is
# easy to rate-limit and then falsely treats an existing project as missing).
set -euo pipefail

PROJECT_NAME="${CLAWQL_LANDING_PAGES_PROJECT:-clawql-website}"
PRODUCTION_BRANCH="${CLAWQL_LANDING_PAGES_BRANCH:-main}"
TOKEN="${CLOUDFLARE_API_TOKEN:-}"
ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:-}"
API="https://api.cloudflare.com/client/v4"

if [[ -z "${TOKEN// }" || -z "${ACCOUNT_ID// }" ]]; then
  echo "ERROR: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required."
  exit 1
fi

export CLOUDFLARE_API_TOKEN="$TOKEN"
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT_ID"

WRANGLER="${WRANGLER_CMD:-npx --yes wrangler@4}"

# GET /accounts/:id/pages/projects/:name — 200 exists, 404 missing, 429 retry.
project_get_status() {
  local code
  code="$(
    curl -sS -o /tmp/cf-pages-project.json -w '%{http_code}' \
      -H "Authorization: Bearer ${TOKEN}" \
      -H "Content-Type: application/json" \
      "${API}/accounts/${ACCOUNT_ID}/pages/projects/${PROJECT_NAME}"
  )" || code="000"
  printf '%s' "$code"
}

project_exists_with_retry() {
  local attempt code delay
  delay=2
  for attempt in 1 2 3 4 5; do
    code="$(project_get_status)"
    case "$code" in
      200)
        return 0
        ;;
      404)
        return 1
        ;;
      429|000)
        echo "Pages project GET rate-limited or failed (HTTP ${code}); retry ${attempt}/5 in ${delay}s…"
        sleep "$delay"
        delay=$((delay * 2))
        ;;
      *)
        echo "WARN: unexpected Pages project GET status ${code}; treating as missing."
        return 1
        ;;
    esac
  done
  # Exhausted retries under rate limit: do not create (project likely exists).
  echo "ERROR: could not confirm Pages project ${PROJECT_NAME} (repeated rate limits)."
  echo "  Re-run after a short wait, or deploy with wrangler if the project already exists."
  exit 1
}

if project_exists_with_retry; then
  echo "Cloudflare Pages project already exists: ${PROJECT_NAME}"
  exit 0
fi

echo "Creating Cloudflare Pages project: ${PROJECT_NAME} (production branch: ${PRODUCTION_BRANCH})"
set +e
create_output="$($WRANGLER pages project create "$PROJECT_NAME" --production-branch "$PRODUCTION_BRANCH" 2>&1)"
create_rc=$?
set -e
printf '%s\n' "$create_output"

if [[ "$create_rc" -eq 0 ]]; then
  echo "Created Cloudflare Pages project: ${PROJECT_NAME}"
  exit 0
fi

# Race / stale list: create fails because the project is already present.
if printf '%s' "$create_output" | grep -Eiq 'already exists|code: 8000002'; then
  echo "Cloudflare Pages project already exists (create returned already-exists): ${PROJECT_NAME}"
  exit 0
fi

# Rate limit on create — re-check existence; do not fail hard if GET succeeds.
if printf '%s' "$create_output" | grep -Eiq 'rate limited|code: 10429'; then
  echo "Create hit rate limit; re-checking project existence…"
  sleep 5
  if project_exists_with_retry; then
    echo "Cloudflare Pages project already exists after rate-limited create: ${PROJECT_NAME}"
    exit 0
  fi
fi

if project_exists_with_retry; then
  echo "Create reported an error but project ${PROJECT_NAME} is present — continuing."
  exit 0
fi

echo "ERROR: Failed to create Cloudflare Pages project ${PROJECT_NAME}."
exit 1
