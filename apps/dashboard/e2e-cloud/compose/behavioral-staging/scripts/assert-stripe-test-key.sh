#!/usr/bin/env bash
# Refuse live Stripe keys in behavioral staging CI. Never prints the key value.
set -euo pipefail

KEY="${STRIPE_TEST_SECRET_KEY:-${STRIPE_SECRET_KEY:-}}"

if [[ -z "${KEY}" ]]; then
  echo "stripe-key: unset (infra smoke may continue; billing matrix rows need STRIPE_TEST_SECRET_KEY)"
  exit 0
fi

# Prefix-only checks — do not echo KEY.
if [[ "${KEY}" == sk_live_* ]]; then
  echo "ERROR: STRIPE_TEST_SECRET_KEY looks like a live key (sk_live_). Refusing to start." >&2
  exit 1
fi

if [[ "${KEY}" != sk_test_* ]]; then
  echo "ERROR: STRIPE_TEST_SECRET_KEY must start with sk_test_ (test-mode only)." >&2
  exit 1
fi

echo "stripe-key: test-mode prefix ok (value redacted)"
