#!/usr/bin/env bash
# Decide whether the full Postgres suites run in this workflow run.
# Prints run=true or run=false on stdout, and the reason on stderr.
#
#   PULL_REQUEST:  LABELLED=true, or not a draft and the change touches storage
#   SCHEDULE:      unless the last time the suites ran was a pass on the same code
#   Anything else: run
set -euo pipefail

job_name="Full suites with state in Postgres"

decide() {
  echo "$2" >&2
  echo "run=$1"
  exit 0
}

case "${GITHUB_EVENT_NAME}" in
  pull_request)
    [ "${PR_ACTION}" = "labeled" ] && [ "${PR_ADDED_LABEL}" != "full-run" ] &&
      decide false "a label other than full-run was added"
    [ "${PR_LABELLED}" = "true" ] && decide true "pull request has the full-run label"
    [ "${PR_DRAFT}" = "true" ] && decide false "draft pull request"
    if base="$(git merge-base "${PR_BASE_SHA}" "${PR_HEAD_SHA}")"; then
      files="$(git diff --name-only "${base}" "${PR_HEAD_SHA}")"
      if bash scripts/ci/touches-state-storage.sh "${base}" "${PR_HEAD_SHA}" <<<"${files}" >&2; then
        decide true "pull request touches storage"
      fi
      decide false "pull request does not touch storage"
    fi
    decide true "could not compare this pull request with its base"
    ;;
  schedule)
    # A skipped night is a successful workflow run too. So look for the last run in
    # which the suites job itself finished, rather than the last successful run.
    runs="$(gh run list --repo "${GITHUB_REPOSITORY}" --workflow postgres-suites.yml --branch main \
      --status completed --limit 50 --json headSha,databaseId,event \
      --jq '.[] | select(.event == "schedule" or .event == "workflow_dispatch") | "\(.databaseId) \(.headSha)"')"
    while read -r id sha; do
      [ -n "${id}" ] || continue
      result="$(gh run view "${id}" --repo "${GITHUB_REPOSITORY}" --json jobs \
        --jq ".jobs[] | select(.name == \"${job_name}\") | .conclusion")"
      case "${result}" in
        "" | skipped) continue ;;
        success)
          if git merge-base --is-ancestor "${sha}" "${GITHUB_SHA}" &&
            git diff --quiet "${sha}" "${GITHUB_SHA}"; then
            decide false "main has not changed since the suites passed on ${sha}"
          fi
          decide true "main changed since the suites passed on ${sha}"
          ;;
        *) decide true "the last run of the suites ended with ${result}" ;;
      esac
    done <<<"${runs}"
    decide true "no earlier run of the suites on main"
    ;;
  *) decide true "started by ${GITHUB_EVENT_NAME}" ;;
esac
