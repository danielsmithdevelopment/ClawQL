# Runbook: Runner Problems

## Alerts Covered

- `ClawQLRunnerEventFailuresHigh` (`severity: warning`)
- `ClawQLHighErrorRate` on `/api/runner/v1/*`

## Symptoms

- Spike in `clawql_runner_events_failed_total{reason=~"auth|seq_gap|payload_too_large|validation|storage"}`.
- Sudden drop in `clawql_runners_connected`.
- Users see sessions transition to `blocked` with `RUNNER_NO_RESPONSE` (`runner did not respond in time`), stalled remote turns, or unresponsive hosted terminals / live preview frames.

## Immediate Triage (First 5 Minutes)

1. Inspect runner metrics breakdown by failure reason and event type:
   ```promql
   sum by (reason) (rate(clawql_runner_events_failed_total[5m]))
   clawql_runners_connected
   ```
2. Check console logs for runner protocol status codes (`401`, `409` seq gap, `413` payload too large, `503` storage unavailable):
   ```bash
   kubectl -n clawql logs -l app.kubernetes.io/component=dashboard --tail=150 | grep -E "runner-channel|/api/runner/v1/"
   ```
3. Check whether Postgres `clawql_state` or `clawql_preview_frames` is degraded (`clawql_dependency_up{dependency="postgres"}`):
   - All runner pairing tokens, queued commands, event sequence numbers, partial streams, terminal chunks, and watch deadlines (`Dashboard/runner-channel-watch/*`) live in Postgres across replicas.
4. Check console rate limiter (`clawql_rate_limits`) for `/api/runner/v1/commands`, `/api/runner/v1/events`, or `/api/runner/v1/preview-frame` returning `429`.

## Mitigation and Recovery

- **Case A: `reason="storage"` or `503` errors across all runners**
  1. Check Postgres health via [`docs/runbooks/database-down.md`](./database-down.md).
  2. Verify both console replicas share the exact same `CLAWQL_STATE_HOME` and `CLAWQL_STATE_DATABASE_URL` / `CLAWQL_STATE_SYSTEM_DATABASE_URL`.
- **Case B: `reason="seq_gap"` (`409`) or duplicate delivery errors**
  1. Confirm EVT-06 once-only processing is rejecting stale/out-of-order frames cleanly rather than corrupting state.
  2. Instruct the affected user (if isolated to one runner) to restart `ontologiql runner` so it re-handshakes via `/api/runner/v1/hello` and resynchronizes its last acknowledged sequence number.
- **Case C: `reason="auth"` (`401`) spike**
  1. Check if `CLAWQL_CONNECTION_SECRETS_KEY` or runner token hashing secret drifted between replicas after a deploy.
  2. If a single runner's token was revoked or rotated, the user should re-pair from Console **Runners**.
- **Case D: Stuck expired commands not clearing**
  1. Verify the shared Postgres runner expiry sweeper (`sweepExpiredRunnerCommandsEffect`) is running on active console replicas and `Dashboard/runner-channel-watch/*` entries clear after command TTL.

## Verification

1. Confirm `clawql_runners_connected` recovers to baseline and `rate(clawql_runner_events_failed_total[5m])` drops to near zero.
2. Confirm a test runner completes `/api/runner/v1/hello`, `/api/runner/v1/commands`, and `/api/runner/v1/events` cleanly across alternating console replicas.
3. Update **Runner Connections** on the independent Status Page to **Operational**.
