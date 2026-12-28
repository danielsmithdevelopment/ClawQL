# Runbook: Billing Webhook Backlog

## Alerts Covered

- `ClawQLBillingWebhooksFailing` (`severity: critical`)

## Symptoms

- `rate(clawql_webhook_failures_total{provider="stripe"}[5m]) > 0` or `clawql_billing_webhook_backlog > 0`.
- Stripe Dashboard shows failed or retrying webhook deliveries (`4xx` / `5xx`), or customer plan activations, invoice payments, or cancellations are delayed.

## Immediate Triage (First 5 Minutes)

1. Inspect Prometheus failure reasons for Stripe webhooks:
   ```promql
   sum by (reason) (increase(clawql_webhook_failures_total{provider="stripe"}[15m]))
   clawql_billing_webhook_backlog
   ```
2. Check Stripe Dashboard -> **Developers -> Webhooks -> Event deliveries** for the exact HTTP status code returned by our endpoint (`400`, `401`, `429`, `500`, `503`, or timeout).
3. Check gateway / console webhook logs (no card or customer PII):
   ```bash
   kubectl -n clawql logs -l app.kubernetes.io/instance=clawql-mcp --tail=150 | grep -iE "stripe|webhook|signature|rate limit"
   ```
4. Check `/api/status` (`billingWebhooks: true`) and confirm `STRIPE_WEBHOOK_SECRET` / `CLAWQL_STRIPE_WEBHOOK_SECRET` matches the active Stripe webhook signing secret.

## Mitigation and Recovery

- **Case A: `reason="invalid_signature"` (`400` / `401`)**
  1. Confirm the webhook signing secret in Vault / Kubernetes Secret matches the Stripe endpoint signing secret (watch for trailing newlines or staging vs live mode mismatch).
  2. Verify the ingress / proxy forwards the raw request body unmodified (Stripe HMAC verification fails if middleware parses and re-serializes JSON).
  3. After fixing the secret, replay failed events from the Stripe Dashboard (safe: `stripe-webhook-service.ts` deduplicates processed event IDs via `stripe-webhook-events.json` in `clawql_state` and preserves monotonic subscription timestamps).
- **Case B: `reason="rate_limited"` (`429`)**
  1. Check `webhook-rate-limit.ts` (`clawql_rate_limits` in Postgres) and ingress rate limits for Stripe webhook source IPs during billing cycle bursts.
  2. Raise the webhook IP budget via `CLAWQL_WEBHOOK_RATE_LIMIT_PER_MIN` if legitimate Stripe bursts are hitting 429.
- **Case C: `reason="error"` (`500` / `503`) or permanently unrecoverable event stuck in `failedEventIds`**
  1. Check Postgres health (`clawql_dependency_up{dependency="postgres"}`) and audit chain write health (Stripe webhook processing writes durable WORM audit entries).
  2. List failed event IDs currently in the backlog:
     ```bash
     ontologiql payments stripe webhook list --json
     ```
  3. Once the underlying store recovers, retry a failed event (fetches from Stripe API or reads `--payload`, processes it, removes it from `failedEventIds`, clears `clawql_billing_webhook_backlog`, and writes a `STRIPE_WEBHOOK_RETRIED` WORM audit record):
     ```bash
     ontologiql payments stripe webhook retry <evt_id> --principal operator:<your-name>
     ```
  4. If a specific event is permanently unrecoverable (e.g., deleted test customer or obsolete malformed payload) and verified safe to drop, dismiss it with an explicit reason so `ClawQLBillingWebhooksFailing` clears cleanly (writes a `STRIPE_WEBHOOK_DISMISSED` WORM audit record with operator, event ID, and reason):
     ```bash
     ontologiql payments stripe webhook dismiss <evt_id> \
       --reason "Verified obsolete test event; subscription state reconciled manually" \
       --principal operator:<your-name>
     ```
  5. Confirm the operator action was sealed into the WORM payment audit log:
     ```bash
     ontologiql payments audit --correlation-id <evt_id>
     ```

## Verification

1. Confirm Stripe test event / replayed events return HTTP `200` and increment `clawql_webhooks_total{provider="stripe", outcome="ok"}`.
2. Confirm `clawql_billing_webhook_backlog == 0` and `ClawQLBillingWebhooksFailing` clears in Alertmanager.
3. Update **Billing** on the independent Status Page to **Operational**.

## Post-Incident Follow-Up

- Reconcile affected org entitlements against Stripe subscription state to ensure no paying customer was left read-only or unprovisioned.
