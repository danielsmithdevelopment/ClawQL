# Runbook: Bad Deploy

## Alerts Covered

- `ClawQLHighErrorRate` (`severity: critical` — HTTP 5xx error rate > 0.5% for 5m)
- `ClawQLSignInDown`, `ClawQLChatFailing`, `ClawQLAuditRecordUnsaved` (when correlated with a rollout)
- `ClawQLDiskUsageHigh` / `ClawQLTlsCertExpiringSoon` (when caused by manifest changes)

## Symptoms

- Error rate exceeds `0.5%` for 5 minutes (`sum(rate(clawql_http_request_errors_total[5m])) / sum(rate(clawql_http_requests_total[5m])) > 0.005`), crash-looping pods, readiness probe failures, or broken smoke checks immediately following a Helm release or image rollout.

## Immediate Rollback (Target < 5 Minutes)

1. Confirm the active and previous Helm revisions:
   ```bash
   helm -n clawql history clawql-mcp --max 10
   kubectl -n clawql rollout status deploy/clawql-mcp-dashboard deploy/clawql-mcp --timeout=30s
   ```
2. Check if the release introduced any destructive or forward-only schema migration before rolling back application code. (All Ontologiql Postgres migrations are designed to be expand-first / backward-compatible with the prior release; if a schema change is incompatible, halt traffic before reverting.)
3. **Roll back Helm release to the last known-good revision:**
   ```bash
   helm -n clawql rollback clawql-mcp <PREVIOUS_GOOD_REVISION> --wait --timeout 5m
   ```
4. Verify pods return to `Running` + `Ready` across **both** console replicas and **both** gateway replicas:
   ```bash
   kubectl -n clawql get pods -l app.kubernetes.io/instance=clawql-mcp
   ```
5. Verify `/api/e2e/*` still returns `404` in hosted production and hosted lockdown flags remain intact.

## Post-Rollback Verification

1. Check `/api/k8s/health`, `/api/status`, `/healthz`, `/api/metrics`, and `/metrics`.
2. Verify HTTP 5xx error rate drops below `0.5%` and `ClawQLHighErrorRate` clears in Alertmanager.
3. Verify two-replica alternating requests succeed (sign-in, chat turn, runner poll, audit append + verify).
4. Update the independent Status Page back to **Operational**.

## Root-Cause Triage (After Service Is Restored)

1. Capture container logs and exit codes from the failed pods before they are garbage-collected.
2. Compare the bad image digest and Helm diff against the known-good revision.
3. Fix the defect on a feature branch, add a regression test, verify full CI green (including `kind` cluster smoke and `helm-lint`), and re-deploy only after review.
