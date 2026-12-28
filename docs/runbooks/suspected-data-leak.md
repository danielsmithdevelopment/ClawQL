# Runbook: Suspected Data Leak

## Alerts Covered

- `ClawQLCrossOrgRefusalDetected` (`severity: critical` — fires on **any** non-zero increase of `clawql_cross_org_refusals_total`)
- `ClawQLAuditChainCheckFailed` (`severity: critical`)
- Customer or internal report of cross-tenant visibility or telemetry leakage

## Severity & Escalation

Treat every suspected data leak or cross-org refusal as **SEV-1 Security Incident** until proven benign (e.g., an authenticated user mistyping an ID that was cleanly refused by RLS/authz).

## Immediate Containment (First 15 Minutes)

1. **Identify the surface and scope without printing customer content:**
   ```promql
   increase(clawql_cross_org_refusals_total[15m])
   ```
   Check which `surface` fired (`console`, `gateway`, `runner`, `documents`, `keys`, `audit`, `export`).
2. **Verify tenant isolation defenses are intact:**
   - Check Postgres Row-Level Security (RLS) is still `FORCE ROW LEVEL SECURITY` on `clawql_state`, `clawql_audit_chain`, `clawql_document_jobs`, `clawql_document_staging`, and `clawql_preview_frames`:
     ```sql
     SELECT relname, relrowsecurity, relforcerowsecurity
     FROM pg_class
     WHERE relname IN (
       'clawql_state',
       'clawql_audit_chain',
       'clawql_document_jobs',
       'clawql_document_staging',
       'clawql_preview_frames'
     );
     ```
   - Verify the runtime DB role (`CLAWQL_STATE_DATABASE_URL`) does NOT have `BYPASSRLS` or `SUPERUSER`:
     ```sql
     SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname LIKE 'clawql%';
     ```
3. **Verify audit chain integrity:**
   - Check `clawql_audit_chain_check_ok` and run `verifyManagedAuditChainEffect` for the affected orgs.
   - Pull the exact timeline of refused and succeeded requests from `clawql_audit_chain` (append-only).
4. **Stop ongoing exposure immediately if a bug is confirmed:**
   - If a specific route or recent deploy introduced a cross-org bug, execute [`docs/runbooks/bad-deploy.md`](./bad-deploy.md) immediately or block the affected route at ingress/WAF.
   - If a leaked credential or hijacked session is responsible, revoke it immediately via [`docs/runbooks/leaked-key.md`](./leaked-key.md).
   - If customer content leaked into logs, traces, or metrics, disable the affected telemetry sink/exporter immediately, purge affected log/trace retention windows, and verify with the T31 Step 3 canary-word test.

## Evidence Preservation

1. Preserve immutable snapshots of relevant `clawql_audit_chain` rows, ingress access logs (metadata only), and Kubernetes deployment digests.
2. Document:
   - First timestamp of suspected exposure
   - Exact org IDs affected (or confirmed zero cross-org reads succeeded)
   - Whether data left the tenant boundary or was refused at the gate

## Verification & Notification

1. Add a regression test reproducing the exact cross-org attempt (if caused by a bug) before re-enabling traffic.
2. Confirm `clawql_cross_org_refusals_total` rate returns to `0` and RLS/audit checks pass.
3. Coordinate with leadership and legal review on customer breach notification obligations and regulatory timelines if any unauthorized disclosure occurred.
